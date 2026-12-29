import type { HeartbeatRequest, LocalEnvAsk, LocalEnvReport } from "@nd-factory/contracts/machine-endpoint";
import { createIsolatedDockerPipe } from "../docker-config.ts";
import type { RelayResultJobs } from "../approval-triages.ts";
import type { CommandRunner } from "../command.ts";
import type { FeatureFlagHolder } from "../feature-flags.ts";
import { LocalEnvFailure } from "../local-env/containers.ts";
import { createLocalEnvs } from "../local-env/envs.ts";
import type { LocalEnvDeps } from "../local-env/start.ts";
import { readGateKey } from "../local-env/gate.ts";
import { createEnvSessions } from "../local-env/sessions.ts";
import { type NdAppAsk, ndAppAsksOf, ndAppEntryArgs, type NdAppOutcome, writeNdAppOutcome } from "../local-env/nd-app.ts";
import { isMachineStopped, readStopMark } from "../pc-stops.ts";
import { containerImage, sessionNames, SHORT_MS, WORK } from "../session-containers.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { Sessions } from "./sessions.ts";

// ローカル検証環境を、`nd-app`・API の頼み・セッションと PC の停止につなぐ（docs/nd-factory/detail/local-environments.md の「つなぐ所」）。
// 立てる・止める手順と決まりは local-env/ が持つ。どの操作も、検証環境ごとの 1 つの順番待ち（envs.ts）を通る

/** 止める決まりを見る間隔。5 分を超えると、スリープしていたとみて数え直す */
const CHECK_MS = 60_000;
/** セッションの止まった知らせを、検証環境の停止のために待たせる上限。起こしている途中なら、知らせを先に送り、起き終わってから止める */
const STOP_WAIT_MS = 60_000;
/** 名前にする主リポジトリの名前が分からないか、使える文字が無いときの名前 */
const FALLBACK_NAME = "app";

export type LocalEnvKeeperDeps = {
  readonly docker: CommandRunner;
  readonly containersAllowed: () => boolean;
  readonly featureFlags: FeatureFlagHolder;
  readonly sessions: { readonly manager: Pick<Sessions["manager"], "state" | "reports" | "underway">; readonly jobs: RelayResultJobs; readonly containerOf: (sessionId: string) => string };
  /** PC の空いているポートの見方。省けば本物 */
  readonly freeHosts?: LocalEnvDeps["freeHosts"];
};

/** 主リポジトリの名前から、`<名前>.localhost` に使える名前を作る。`taken` にあれば番号を足す */
export function localEnvNameFor(repository: string | undefined, taken: ReadonlySet<string>): string {
  const slug = (repository?.split("/").at(-1) ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 50).replace(/^-+|-+$/g, "");
  const base = slug === "" ? FALLBACK_NAME : slug;
  let name = base;
  for (let n = 2; taken.has(name); n += 1) name = `${base}-${n}`;
  return name;
}

const refused = (code: Extract<NdAppOutcome, { result: "refused" }>["code"], details: readonly string[] = []): NdAppOutcome => ({ result: "refused", code, details: [...details] });
const askKey = ({ project_id, kind, requested_at }: LocalEnvAsk): string => `${project_id} ${kind} ${requested_at}`;

/** 知らせる状態と、送り終えたもの。変わった分だけを載せる */
function createReports() {
  const latest = new Map<string, LocalEnvReport>();
  const sent = new Map<string, string>();
  /** すぐ知らせるもの。メモリの量だけの変化は、次のハートビートに載せる */
  const urgent = new Set<string>();
  const unsent = (): LocalEnvReport[] => [...latest.values()].filter((report) => sent.get(report.project_id) !== JSON.stringify(report));
  return {
    put: (report: LocalEnvReport): void => {
      const shape = ({ env }: LocalEnvReport): string => JSON.stringify(env === null ? null : { ...env, memory_mb: null });
      const before = latest.get(report.project_id);
      if (before === undefined || shape(before) !== shape(report)) urgent.add(report.project_id);
      latest.set(report.project_id, report);
    },
    unsent,
    /** 在ると知らせたか、知らせるところか */
    isShown: (projectId: string): boolean => (latest.get(projectId)?.env ?? null) !== null,
    isUrgent: (): boolean => urgent.size > 0,
    delivered: (reports: readonly LocalEnvReport[]): void => {
      for (const report of reports) {
        const text = JSON.stringify(report);
        sent.set(report.project_id, text);
        if (JSON.stringify(latest.get(report.project_id)) !== text) continue;
        urgent.delete(report.project_id);
        if (report.env !== null) continue;
        latest.delete(report.project_id);
        sent.delete(report.project_id);
      }
    },
    /** 送り終えたことを忘れ、すべてを送り直す */
    resend: (): void => {
      sent.clear();
      for (const projectId of latest.keys()) urgent.add(projectId);
    },
  };
}

export async function createLocalEnvKeeper(base: RunBase, { docker: anyDocker, containersAllowed, featureFlags, sessions, freeHosts }: LocalEnvKeeperDeps) {
  const { dir, io, log, logger, machineId, now, signal, sleep, waker } = base;
  // 起こしている途中でも、止める合図で切り上げる。残ったものは、次に起きたときに片付ける（envs.ts）
  const docker: CommandRunner = async (args, opts) => await anyDocker(args, { ...opts, ...(signal === undefined ? {} : { signal }) });
  const envs = await createLocalEnvs({ dir, docker, pipe: createIsolatedDockerPipe(dir, io.env, io.home), now, sleep: async (ms) => await sleep(ms), ...(freeHosts === undefined ? {} : { freeHosts }) });
  const { manager } = sessions;
  const tracked = await createEnvSessions({ dir, docker, now, containerOf: sessions.containerOf, containers: async () => (await manager.state()).sessions, underway: manager.underway });
  const reports = createReports();
  /** ハートビートの応答を受けたか。受けるまでは、トグルが分からない */
  let isHeard = false;
  /** どのセッションがどのプロジェクトかを受けたか。受けるまでは、最後のセッションの判定をしない */
  let isLearned = false;
  let wasOn = false;
  const isOn = (): boolean => featureFlags.isOn("local_environment");
  /** プロジェクトの主リポジトリ。検証環境の名前の元にする */
  const repositories = new Map<string, string>();
  /** 名前を決めて、まだ覚え書きに無いもの */
  const naming = new Map<string, string>();
  let working = 0;

  const recordOf = (projectId: string) => envs.list().find(({ project_id }) => project_id === projectId);
  const nameOf = (projectId: string): string | undefined => recordOf(projectId)?.name;
  const nameFor = (projectId: string): string => {
    const name = nameOf(projectId) ?? naming.get(projectId) ?? localEnvNameFor(repositories.get(projectId), new Set([...envs.list().map(({ name }) => name), ...naming.values()]));
    naming.set(projectId, name);
    return name;
  };

  /** 今の状態を、次のハートビートで知らせる。合言葉は動いているときだけ添える */
  const publish = async (name: string, project_id: string): Promise<void> => {
    const status = await envs.status(name);
    // 読んでいる間に消した
    if (nameOf(project_id) !== name) return;
    reports.put({ project_id: project_id as LocalEnvReport["project_id"], env: { ...status, gate_key: status.state === "running" ? await readGateKey(docker, name) : null } });
    if (reports.isUrgent()) waker.wake();
  };
  const failed = (step: string, error: unknown): void => {
    if (signal?.aborted !== true) log("local_env_failed", { step, reason: error instanceof LocalEnvFailure ? error.code : "error" });
  };

  /** 立ち上げてよいか。断るなら、その理由 */
  const startRefusal = async (): Promise<NdAppOutcome | null> => {
    if (!isOn()) return refused("feature_off");
    if (await isMachineStopped(dir)) return refused("machine_stopped");
    return containersAllowed() ? null : refused("storage_reserving");
  };
  /** 起こす。`given` が null なら、前に写したコードで起こす。準備中になったことを先に知らせる */
  const start = async (name: string, project_id: string, given: Parameters<typeof envs.start>[1]): Promise<NdAppOutcome> => {
    const refusal = await startRefusal();
    if (refusal !== null) return refusal;
    const started = envs.start(name, given);
    void publish(name, project_id).catch((error: unknown) => failed("status", error));
    const result = await started;
    return result.ok ? { result: "status", env: await envs.status(name) } : refused(result.code, result.details);
  };
  const remove = async (name: string, project_id: string): Promise<NdAppOutcome> => {
    await envs.remove(name);
    naming.delete(project_id);
    reports.put({ project_id: project_id as LocalEnvReport["project_id"], env: null });
    return { result: "removed" };
  };
  /** 操作 1 つを行い、終わった後の状態を知らせる。投げずに、失敗も結果にする */
  const operate = async (name: string, project_id: string, work: () => Promise<NdAppOutcome>): Promise<NdAppOutcome> => {
    working += 1;
    try {
      return await work();
    } catch (error) {
      failed("operation", error);
      return error instanceof LocalEnvFailure ? refused(error.code, error.details) : refused("error");
    } finally {
      if (nameOf(project_id) === name) await publish(name, project_id).catch((error: unknown) => failed("status", error));
      // 初めての環境定義が検査に外れると、準備中と知らせた後で、覚え書きが無くなる
      else if (reports.isShown(project_id)) reports.put({ project_id: project_id as LocalEnvReport["project_id"], env: null });
      working -= 1;
      waker.wake();
    }
  };

  // ---- セッションの中の nd-app ----

  const answer = async (sessionId: string, ask: NdAppAsk): Promise<NdAppOutcome> => {
    if (!isOn()) return refused("feature_off");
    const projectId = tracked.projectOf(sessionId);
    if (projectId === null) return refused("no_project");
    const name = nameFor(projectId);
    return await operate(name, projectId, async () => {
      await envs.used(name);
      switch (ask.op) {
        case "up": {
          const container = sessions.containerOf(sessionId);
          const image = await containerImage(docker, container, SHORT_MS);
          if (image === null) return refused("docker_failed");
          return await start(name, projectId, { project_id: projectId, definition: ask.definition, source: { volume: sessionNames(sessionId, machineId).work, mount: WORK, path: ask.path, image } });
        }
        case "stop":
          return { result: "status", env: await envs.stop(name, "user") };
        case "remove":
          return await remove(name, projectId);
        case "status":
          return { result: "status", env: await envs.status(name) };
      }
    });
  };
  /** 受けた頼みと、書き戻す結果。まだ終えていなければ null。頼みが共有の場所から消えるまで残し、同じ頼みを 2 回行わない */
  const answers = new Map<string, { readonly sessionId: string; outcome: NdAppOutcome | null }>();
  const deliver = async (requestId: string): Promise<void> => {
    const kept = answers.get(requestId);
    if (kept?.outcome != null) await writeNdAppOutcome(sessions.jobs, kept.sessionId, requestId, kept.outcome);
  };
  const accept = async (sessionId: string, ask: NdAppAsk): Promise<void> => {
    const kept: { readonly sessionId: string; outcome: NdAppOutcome | null } = { sessionId, outcome: null };
    answers.set(ask.request_id, kept);
    kept.outcome = await answer(sessionId, ask);
    log("local_env_asked", { session_id: sessionId, op: ask.op, result: kept.outcome.result === "refused" ? kept.outcome.code : kept.outcome.result });
    await deliver(ask.request_id);
  };

  // ---- フロントと API の頼み ----

  /** 受けた頼み。応答に載らなくなるまで残し、同じ頼みを 2 回行わない */
  const taken = new Set<string>();
  let results: readonly LocalEnvAsk[] = [];
  const doAsk = async (ask: LocalEnvAsk): Promise<void> => {
    const { project_id, kind } = ask;
    const name = nameOf(project_id);
    // この PC に無い。残っている行を消してもらう
    if (name === undefined) reports.put({ project_id, env: null });
    else
      await operate(name, project_id, async () => {
        if (kind === "start") return await start(name, project_id, null);
        return kind === "remove" ? await remove(name, project_id) : { result: "status", env: await envs.stop(name, "user") };
      });
    results = [...results, ask];
    waker.wake();
  };

  // ---- 止める決まり ----

  const projects = (): ReadonlySet<string> => new Set(envs.list().map(({ project_id }) => project_id));
  /** 止める決まりに当たれば止める */
  const judge = async (projectId: string): Promise<void> => {
    const mark = await readStopMark(dir).catch(() => null);
    // PC を休ませている間はセッションが 0 になるが、最後のセッションが止まったのではない。止め終えた印の後に起きたものは、ここで止める
    const isResting = mark !== null && mark.phase !== "starting";
    const [stopped] = await envs.check(isResting || !isLearned ? () => [] : tracked.of, projectId);
    if (stopped !== undefined) logger.info("local_env_stopped", { reason: stopped.reason });
    const name = nameOf(projectId);
    if (mark?.phase === "stopped" && name !== undefined && (await envs.status(name)).state === "running") await envs.stop(name, "machine");
    if (name !== undefined) await publish(name, projectId);
  };
  const judging = new Set<string>();
  let checkAtMs = 0;
  const check = async (): Promise<void> => {
    await tracked.refresh(projects());
    await Promise.all(
      [...projects()].map(async (projectId) => {
        // 起こしている途中の検証環境の判定は、起き終わるまで待つ
        if (judging.has(projectId) || signal?.aborted === true) return;
        judging.add(projectId);
        await judge(projectId)
          .catch((error: unknown) => failed("check", error))
          .finally(() => judging.delete(projectId));
      }),
    );
  };

  // ---- セッションの中の入口 ----

  /** 入口を置いたセッション */
  const entered = new Set<string>();
  const placeEntries = async (running: readonly string[]): Promise<void> => {
    for (const sessionId of entered) if (!running.includes(sessionId)) entered.delete(sessionId);
    for (const sessionId of running) {
      const wanted = isOn() && tracked.projectOf(sessionId) !== null;
      if (wanted === entered.has(sessionId)) continue;
      const placed = await docker(ndAppEntryArgs(sessions.containerOf(sessionId), wanted), { timeoutMs: SHORT_MS }).catch(() => null);
      // 置けなければ、次のハートビートで試し直す
      if (placed?.code !== 0) continue;
      if (wanted) entered.add(sessionId);
      else entered.delete(sessionId);
    }
  };

  return {
    /** 指示でセッションを止めたか消した。最後のセッションなら検証環境も止め、その名前を返す */
    sessionStopped: async (sessionId: string, isRestarting: boolean): Promise<string | null> => {
      entered.delete(sessionId);
      const projectId = tracked.projectOf(sessionId);
      const before = projectId === null ? undefined : recordOf(projectId);
      tracked.ended(sessionId, isRestarting);
      if (projectId === null || isRestarting || (before?.phase !== "running" && before?.phase !== "starting")) return null;
      const stopping = tracked
        .refresh(projects())
        .then(async () => await judge(projectId))
        .catch((error: unknown) => failed("check", error));
      await Promise.race([stopping, sleep(STOP_WAIT_MS)]);
      // 間隔ごとの判定が先に止めていても、このセッションに連れて止めたものに数える
      const after = recordOf(projectId);
      return after?.phase === "stopped" && after.reason === "last_session" ? after.name : null;
    },
    area: {
      busy: () => working > 0,
      poll: (at) => {
        if (at < checkAtMs) return;
        checkAtMs = at + CHECK_MS;
        // トグルを Off にした後も、残った検証環境は決まりのとおりに止める
        if (envs.list().length > 0) void check().catch((error: unknown) => failed("check", error));
      },
      clockBack: () => {
        checkAtMs = 0;
      },
      unreported: () => isOn() && (results.length > 0 || reports.isUrgent()),
      heartbeat: (): Partial<HeartbeatRequest> => {
        if (!isOn()) return {};
        const changed = reports.unsent();
        return { ...(changed.length === 0 ? {} : { local_envs: changed }), ...(results.length === 0 ? {} : { local_env_results: [...results] }) };
      },
      reported: (body) => {
        reports.delivered(body.local_envs ?? []);
        const settled = new Set(body.local_env_results?.map(askKey));
        results = results.filter((result) => !settled.has(askKey(result)));
      },
      heard: (response, running) => {
        if (response.shared_document_places !== undefined) {
          const unsent = new Set<string>(manager.reports().flatMap(({ kind, session_id }) => (kind === "stopped" ? [session_id] : [])));
          tracked.learn(response.shared_document_places, running, (sessionId) => unsent.has(sessionId));
          for (const { session_id, project } of response.session_projects ?? []) {
            const projectId = tracked.projectOf(session_id);
            const primary = project.repositories.find((repository) => repository.primary);
            if (projectId !== null && primary !== undefined) repositories.set(projectId, primary.github_repo);
          }
          // 起きた後の初めの応答で、間隔を待たずに判定する
          if (!isLearned) checkAtMs = 0;
          isLearned = true;
        }
        isHeard = true;
        if (isOn() && !wasOn) reports.resend();
        wasOn = isOn();
        void placeEntries(running.flatMap(({ session_id, state }) => (state === "running" ? [session_id] : [])));
        const wanted = response.local_envs_wanted ?? [];
        const keys = new Set(wanted.map(askKey));
        for (const key of taken) if (!keys.has(key)) taken.delete(key);
        for (const ask of isOn() ? wanted : []) {
          if (taken.has(askKey(ask))) continue;
          taken.add(askKey(ask));
          void doAsk(ask);
        }
      },
      readRequests: async (reading) => {
        // トグルが分かるまでは、頼みを残しておく
        if (!isHeard) return false;
        const asks = ndAppAsksOf(reading);
        const present = new Set(asks.map(({ request_id }) => request_id));
        for (const [requestId, { sessionId }] of answers) if (sessionId === reading.container_id && !present.has(requestId)) answers.delete(requestId);
        for (const ask of asks) {
          if (answers.has(ask.request_id)) await deliver(ask.request_id);
          else void accept(reading.container_id, ask);
        }
        return false;
      },
      answersWhilePaused: true,
    } satisfies RunArea as RunArea,
  };
}
