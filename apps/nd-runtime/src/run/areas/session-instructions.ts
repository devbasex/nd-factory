import { sessionInstructionsResponse, sessionReportsResponse } from "@nd-factory/contracts/machine-endpoint";
import { SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { createBrowserLinks } from "../../browser-links.ts";
import { createEditorLinks, type EditorLinkDeps } from "../../editor.ts";
import { createMachineLoad } from "../../machine-load.ts";
import { createMachineStatusLinks } from "../../machine-status-links.ts";
import { createMachineStatusReads } from "../../machine-status-reads.ts";
import { createMachineStatus } from "../../machine-status.ts";
import { createSessionTerminals } from "../../session-terminals.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, isUnanswered, type Step } from "../link.ts";

/** セッションのコンテナの指示と知らせ、セッションのエディター・手元の Chrome・「ステータス」パネルへの接続 */
export function createArea({ base: { deps, io, log, machineId, now, persist, sleep, status, waker }, link: { exchange, finish, handleFailure }, collector, queues, sessions, stops: { interruptions }, storage, featureFlags }: RunContext): RunArea {
  const sessionContainers = sessions.manager;
  let sessionInstructionsDue = false;
  /** 一時停止からの再開の指示の世代。動いた知らせが、始めた知らせか再開の知らせかを見分ける */
  const unpauses = new Map<string, number>();
  const terminals = createSessionTerminals({
    links: sessions.links,
    log,
    // サインアウトなどで切られたのなら、応答に close が載っている
    onUnlinked: () => {
      sessionInstructionsDue = true;
      waker.wake();
    },
  });
  /** エディターと手元の Chrome の、中継へのつなぎ。起こす合図の WebSocket とも、要求を 1 本ずつ送る列とも別に動く */
  const linkDeps: EditorLinkDeps = {
    links: sessions.links,
    ...(deps.editorConnect === undefined ? {} : { connect: deps.editorConnect }),
    // フィーチャートグルが Off の間は、置いてある一覧も無いものとして答える
    omitted: async (sessionId, from) => {
      if (!featureFlags.isOn("session_move")) return { ok: false, error: "not_found" };
      const reply = await sessions.carryOmitted[from].read(sessionId);
      const leftBytes = from === "left" ? storage.sessionBytes(sessionId) : null;
      return reply.ok && leftBytes !== null ? { ...reply, left_bytes: leftBytes } : reply;
    },
    terminals,
    log,
  };
  const editorLinks = createEditorLinks(linkDeps);
  const browserLinks = createBrowserLinks({ ...linkDeps, now });
  /** 「ステータス」パネルと、API と MCP からの頼みに返す測定。並んだ頼みには同じ結果を返す */
  const measure = createMachineStatus({
    engine: sessions.engine,
    load: createMachineLoad({ platform: io.platform, now, wait: sleep }),
    platform: io.platform,
    machineId,
    collectorName: collector.name,
    storage: () => storage.report().storage ?? null,
    containerSizes: storage.containerSizes,
    workspaceSizes: sessions.workspaceSizes,
    runsOf: queues.runningOf,
    now,
    log,
  });
  const machineStatusLinks = createMachineStatusLinks({ ...(deps.editorConnect === undefined ? {} : { connect: deps.editorConnect }), log, measure });
  const machineStatusReads = createMachineStatusReads({ measure, log, onDone: () => waker.wake() });

  /** セッションのコンテナの指示を受け取り、裏で処理を始める */
  const doSessionInstructions = async (): Promise<Step> => {
    sessionInstructionsDue = false;
    // 断られても、ここでは何もしない: 受け取りの要求で失うものは無く、繰り返さないことは下で sessionInstructionsDue に残す
    const { data, failed } = await exchange("session_instructions", "session_instructions/list", { teams: true, secrets: true, consultations: true, runs: true, clis: true, cloud_tokens: true, languages: true, handoffs: true, editors: true, terminals: true, browsers: true, handovers: true, materials: true, forces: true, machine_statuses: true }, sessionInstructionsResponse, [], () => undefined);
    if (failed !== null) {
      sessionInstructionsDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    interruptions.instructed(data.instructions);
    sessionContainers.accept(data.instructions, data.enabled_team_ids ?? []);
    // つないだ直後の要求に間に合うよう、開いてよい ID を先に受ける
    terminals.accept(data.terminals ?? []);
    editorLinks.accept(data.editors ?? []);
    browserLinks.accept(data.browsers ?? []);
    machineStatusLinks.accept(data.machine_statuses ?? []);
    for (const { session_id, generation } of data.instructions.filter((i) => i.kind === "unpause")) unpauses.set(session_id, generation);
    if (sessions.generations.note(data.instructions)) await persist();
    for (const { session_id } of data.instructions.filter((i) => i.kind === "start")) queues.restarted(session_id);
    return await finish(null);
  };

  /** セッションのコンテナの知らせを送る。閉じたと返った知らせ（前の世代・もう無いセッション）も、片付ける */
  const doSessionReports = async (): Promise<Step> => {
    const reports = sessionContainers.reports().slice(0, SESSION_CONTAINERS_MAX);
    // 断られても、ここでは何もしない: 受けられたときと同じく、下で知らせを片付けて送り直さない。会話への知らせは要求の列が出す
    const { data, failed } = await exchange("session_reports", "session_reports/create", { reports }, sessionReportsResponse, reports.map((r) => r.session_id), () => undefined);
    if (isSettled(failed)) sessionContainers.sent(reports);
    // 止まったとサーバーが受けてから、別の PC で再開するためのコピーを裏で作る
    for (const [at, report] of reports.entries()) if (report.kind === "stopped" && data?.results[at] === "recorded") sessions.carries.make(report.session_id, report.generation);
    // サーバーは、動いていると知ったセッションにだけ、ミッションの証明を発行する
    const started = reports.filter((report, at) => report.kind === "running" && data?.results[at] === "recorded");
    for (const { session_id } of started) sessions.missionTokenKeeper.release(session_id);
    for (const { session_id } of started) sessions.connectorProofKeeper.release(session_id);
    // サーバーは、動いていると知ったセッションにだけクラウドの証明を渡す。先に求めると断られ、次に求めるまで間が空く
    for (const { session_id, generation } of started) {
      if (unpauses.get(session_id) !== generation) continue;
      unpauses.delete(session_id);
      sessions.cloudTokenKeeper.resume(session_id);
    }
    if (started.length > 0) {
      void sessions.followMissions();
      void sessions.followConnectors();
    }
    return await finish(failed);
  };
  return {
    steps: { session_instructions: doSessionInstructions, session_reports: doSessionReports },
    due: () => ({ sessionInstructionsDue, sessionReportsDue: sessionContainers.reports().length > 0 }),
    unreported: () => !status.paused && machineStatusReads.result() !== null,
    heartbeat: () => {
      const measured = status.paused ? null : machineStatusReads.result();
      return { terminals: terminals.report(), ...(measured === null ? {} : { machine_status_result: measured }) };
    },
    reported: ({ machine_status_result: measured }) => {
      if (measured !== undefined) machineStatusReads.sent(measured);
    },
    heard: (response) => {
      if (response.has_session_instructions === true) sessionInstructionsDue = true;
      if (!status.paused) machineStatusReads.accept(response.machine_status_wanted ?? []);
    },
    woken: (type) => {
      if (type === "session") sessionInstructionsDue = true;
    },
    busy: () => browserLinks.busy(),
    // コンテナの部分が替わると、その中で開いているシェルが終わり、処理している指示が途中で切れる
    usesPart: () => browserLinks.busy() || terminals.report().open > 0 || sessionContainers.entrusting(),
    close: () => {
      terminals.closeAll();
      editorLinks.closeAll();
      browserLinks.closeAll();
      machineStatusLinks.closeAll();
    },
  };
}
