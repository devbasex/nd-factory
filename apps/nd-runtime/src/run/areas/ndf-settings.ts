import { ndfSettingReportResponse, type NdfSettingResultsRequest, ndfSettingResultsResponse, ndfSettingsResponse } from "@nd-factory/contracts/machine-endpoint";
import { isSessionContainer, NDF_PC_PLACE } from "@nd-factory/contracts/rows/local";
import { join } from "node:path";
import { RUNS_POLL_MS } from "../../ndf-runs.ts";
import { createNdfSettingsWriter } from "../../ndf-setting-changes.ts";
import { createNdfSettingPulls } from "../../ndf-setting-pulls.ts";
import { createNdfSettingsReader, devSettingsReceiver, devSettingsRunner, pcSettingsPath, pcSettingsRunner, readPcSettings, sessionSettingsReceiver, sessionSettingsRunner, type SettingsPlace } from "../../ndf-settings.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, isUnanswered, type Step } from "../link.ts";

/** 設定を渡して読む場所を調べる口 */
function createPlacesReader({ base: { io, signal }, collector, readings, sessions }: RunContext): () => Promise<SettingsPlace[]> {
  const { manager: sessionContainers, settingsDelivery, guideMode } = sessions;
  /** NDF の設定を読み、PC の設定を渡すコンテナ。動いているセッションのコンテナと、会話を表示している開発コンテナ */
  const settingsContainers = async () => {
    const running = ((await sessionContainers.state()).sessions ?? []).filter((s) => s.state === "running");
    return [
      ...running.map(({ session_id }) => {
        const container = sessions.containerOf(session_id);
        return { place: session_id as string, run: sessionSettingsRunner(collector.docker, container, signal), receive: sessionSettingsReceiver(collector.docker, container, signal) };
      }),
      ...(readings.containerScan?.containers ?? []).flatMap(({ container_id, docker_container_id: docker }) =>
        docker === undefined || isSessionContainer(container_id) || container_id === NDF_PC_PLACE || readings.placeSeen.get(container_id)?.state !== "running"
          ? []
          : [{ place: container_id, run: devSettingsRunner(collector.docker, docker, signal), receive: devSettingsReceiver(collector.docker, docker, signal) }],
      ),
    ];
  };
  /** 読める場所。先に PC の設定を渡してから読む。コンテナと「PC だけ」（イメージがまだ無い間は出さない） */
  return async () => {
    const argsOf = await sessionContainers.settingsArgs();
    const files = await readPcSettings(io.env, io.home);
    const containers = await settingsContainers();
    // 一時停止中のセッションには渡さず、渡したものの印を残す
    settingsDelivery.retain([...containers.map(({ place }) => place), ...(await sessions.pausedIds())]);
    // 進め方は、NDF を今の版にしているセッションのコンテナにだけ重ねる。開発コンテナの古い NDF は、段階 starter で外へ出る操作を止める
    const sessionFiles = guideMode.settingsFor(files);
    for (const { place, receive } of containers) await settingsDelivery.sync(place, receive, isSessionContainer(place) ? sessionFiles : files);
    return [
      ...containers.map(({ place, run }) => ({ place, run, stamp: settingsDelivery.stampOf(place), undelivered: settingsDelivery.undeliveredOf(place) })),
      ...(argsOf === null ? [] : [{ place: NDF_PC_PLACE, stamp: JSON.stringify(files), run: pcSettingsRunner(collector.docker, argsOf, files, signal) }]),
    ];
  };
}

/** フロントで変えた値を受け取って裏で書き、結果を送る。`onWritten` は、PC のファイルへ書き終えたとき */
function createChanges({ base: { dir, io, log, now, signal, waker }, link: { exchange, finish, handleFailure }, collector, sessions }: RunContext, onWritten: () => void) {
  const { manager: sessionContainers } = sessions;
  /** フロントで変えた値を PC のファイルへ書く。書いたら、待たずにコンテナへ渡して読み直す */
  const settingsWriter = createNdfSettingsWriter({
    pathOf: (scope) => pcSettingsPath(io.env, io.home, scope),
    runnerOf: async (files) => {
      const argsOf = await sessionContainers.settingsArgs();
      return argsOf === null ? null : pcSettingsRunner(collector.docker, argsOf, files, signal);
    },
    flagNamesPath: join(dir, "ndf-flag-names.json"),
    onResult: onWritten,
    onProblem: () => {
      if (signal?.aborted !== true) log("ndf_settings_not_written", { reason: "error" });
    },
  });
  /** リポジトリの変更を Pull Request にする。PC への書き込みを待たせないよう、別に進める */
  const settingPulls = createNdfSettingPulls({
    docker: collector.docker,
    argsOf: () => sessionContainers.settingsPullArgs(),
    runner: async () => {
      const argsOf = await sessionContainers.settingsArgs();
      return argsOf === null ? null : pcSettingsRunner(collector.docker, argsOf, {}, signal);
    },
    now,
    signal,
    onResult: () => waker.wake(),
    onProblem: () => {
      if (signal?.aborted !== true) log("ndf_settings_not_written", { reason: "pull" });
    },
  });
  /** まだ送っていない、ndf設定の変更の結果。無ければ null */
  const settingResults = (): NdfSettingResultsRequest | null => {
    const written = settingsWriter.results();
    const pulls = settingPulls.results();
    return pulls.length === 0 ? written : { results: [], ...written, pulls: [...pulls] };
  };
  let settingChangesDue = false;

  /** フロントで変えた ndf設定を受け取り、裏で書く */
  const doSettingChanges = async (): Promise<Step> => {
    settingChangesDue = false;
    // 断られても、ここでは何もしない: 受け取りの要求で失うものは無く、繰り返さないことは下で settingChangesDue に残す
    const { data, failed } = await exchange("setting_changes", "ndf_settings/list", {}, ndfSettingsResponse, [], () => undefined);
    if (failed !== null) {
      settingChangesDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    void settingsWriter.accept(data);
    void settingPulls.accept(data.repositories);
    return await finish(null);
  };

  /** ndf設定の変更の結果を送る。閉じたと返った結果も片付ける */
  const doSettingResults = async (): Promise<Step> => {
    const request = settingResults();
    if (request === null) return {};
    // 断られても、ここでは何もしない: 受けられたときと同じく、下で結果を片付けて送り直さない
    const { failed } = await exchange("setting_results", "ndf_setting_results/create", request, ndfSettingResultsResponse, [], () => undefined);
    if (isSettled(failed)) {
      settingsWriter.sent(request);
      settingPulls.sent(request.pulls ?? []);
    }
    return await finish(failed);
  };

  return {
    steps: { setting_changes: doSettingChanges, setting_results: doSettingResults },
    due: () => ({ settingChangesDue, settingResultsDue: settingResults() !== null }),
    /** サーバーが、受け取っていない変更があると知らせた */
    noted: () => {
      settingChangesDue = true;
    },
    acceptFlags: settingsWriter.acceptFlags,
  };
}

/** ndf設定の読み取りと変更（ndf-settings.ts） */
export function createArea(context: RunContext): RunArea {
  const {
    base: { log, signal, status, waker },
    link: { exchange, finish },
    sessions: { guideMode },
  } = context;
  /** ndf設定（ndf-settings.ts）。読み終わりは待たず、会話の送信を止めない */
  const ndfSettings = createNdfSettingsReader({ signal, onReading: () => waker.wake(), onProblem: () => log("ndf_settings_not_read", { reason: "error" }) });
  /** 持ち主がフロントで見ている場所（最後のハートビートの応答）と、フロントが場所を開いたと知らされたか */
  let settingsViewed: string | null = null;
  let settingsAsked = false;
  let settingsPollAtMs = 0;
  let settingsPolling = false;
  /** 次の繰り返しで、間隔を待たずに場所を調べ直す */
  const pollSoon = (): void => {
    settingsPollAtMs = 0;
    waker.wake();
  };
  const settingsPlaces = createPlacesReader(context);
  const changes = createChanges(context, pollSoon);
  /** 間隔が来ていれば、読むべき場所を調べて読み始める。一時停止の間は読まない */
  const pollSettings = (at: number): void => {
    if (status.paused || settingsPolling || at < settingsPollAtMs) return;
    settingsPollAtMs = at + RUNS_POLL_MS;
    settingsPolling = true;
    void (async () => ndfSettings.poll(await settingsPlaces(), settingsViewed, at))()
      .catch(() => {
        if (signal?.aborted !== true) log("ndf_settings_not_read", { reason: "error" });
      })
      .finally(() => {
        settingsPolling = false;
      });
  };

  /** ndf設定の読み取りを 1 つ送る。サーバーが定義の本体を持たなければ、同じ読み取りに添えて次に送る */
  const doSettings = async (): Promise<Step> => {
    const request = ndfSettings.due();
    if (request === null) return {};
    // 断られても、ここでは何もしない: 受けられたときと同じく、下で読み取りを片付けて送り直さない。会話への知らせは要求の列が出す
    const { data, failed } = await exchange("settings", "ndf_setting_reports/create", request, ndfSettingReportResponse, [request.reading.place], () => undefined);
    if (isSettled(failed)) ndfSettings.sent(request, data);
    return await finish(failed);
  };

  return {
    steps: { settings: doSettings, ...changes.steps },
    due: () => ({ settingsDue: ndfSettings.due() !== null, settingsAsked, ...changes.due() }),
    sending: () => {
      settingsAsked = false;
    },
    heard: (response) => {
      if (response.has_ndf_setting_changes === true) changes.noted();
      settingsViewed = response.ndf_settings_viewed ?? null;
      if (settingsViewed !== null) pollSoon();
      // 進め方が変わったら、間隔を待たずにコンテナへ渡す
      if (guideMode.accept(response.guide_mode)) pollSoon();
      // 送っている間に一時停止したら書かない（再開した後のハートビートで受け直す）
      if (!status.paused && response.ndf_features !== undefined) void changes.acceptFlags(response.ndf_features);
    },
    woken: (type) => {
      if (type === "settings") settingsAsked = true;
    },
    poll: pollSettings,
    clockBack: () => {
      settingsPollAtMs = 0;
    },
  };
}
