import { sessionInstructionsResponse, sessionReportsResponse } from "@nd-factory/contracts/machine-endpoint";
import { SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { createIsolatedDockerExec, createIsolatedDockerRunner } from "../../docker-config.ts";
import { createBrowserLinks } from "../../browser-links.ts";
import { createEditorLinks, type EditorLinkDeps } from "../../editor.ts";
import { createSessionTerminals } from "../../session-terminals.ts";
import { openTerminalShell } from "../../terminal-shell.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, isUnanswered, type Step } from "../link.ts";

/** セッションのコンテナの指示と知らせ、セッションのエディターと手元の Chrome への接続 */
export function createArea({ base: { deps, dir, io, log, now, persist, waker }, link: { exchange, finish, handleFailure }, queues, sessions, stops: { interruptions }, storage, featureFlags }: RunContext): RunArea {
  const sessionContainers = sessions.manager;
  let sessionInstructionsDue = false;
  const docker = deps.sessionDocker ?? createIsolatedDockerRunner(dir, io.env, io.home);
  const terminals = createSessionTerminals({
    openShell: async (sessionId, folder, size) => await openTerminalShell(docker, sessions.containerOf(sessionId), folder, size),
    log,
    // サインアウトなどで切られたのなら、応答に close が載っている
    onUnlinked: () => {
      sessionInstructionsDue = true;
      waker.wake();
    },
  });
  /** エディターと手元の Chrome の、中継へのつなぎ。起こす合図の WebSocket とも、要求を 1 本ずつ送る列とも別に動く */
  const linkDeps: EditorLinkDeps = {
    exec: deps.editorExec ?? createIsolatedDockerExec(dir, io.env, io.home),
    ...(deps.editorConnect === undefined ? {} : { connect: deps.editorConnect }),
    container: (sessionId) => sessions.containerOf(sessionId),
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

  /** セッションのコンテナの指示を受け取り、裏で処理を始める */
  const doSessionInstructions = async (): Promise<Step> => {
    sessionInstructionsDue = false;
    const { data, failed } = await exchange("session_instructions", "session_instructions/list", { teams: true, secrets: true, consultations: true, runs: true, clis: true, cloud_tokens: true, languages: true, handoffs: true, editors: true, terminals: true, browsers: true, handovers: true, materials: true, forces: true }, sessionInstructionsResponse);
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
    if (sessions.generations.note(data.instructions)) await persist();
    for (const { session_id } of data.instructions.filter((i) => i.kind === "start")) queues.restarted(session_id);
    return await finish(null);
  };

  /** セッションのコンテナの知らせを送る。閉じたと返った知らせ（前の世代・もう無いセッション）も、片付ける */
  const doSessionReports = async (): Promise<Step> => {
    const reports = sessionContainers.reports().slice(0, SESSION_CONTAINERS_MAX);
    const { data, failed } = await exchange("session_reports", "session_reports/create", { reports }, sessionReportsResponse, reports.map((r) => r.session_id));
    if (isSettled(failed)) sessionContainers.sent(reports);
    // 止まったとサーバーが受けてから、別の PC で再開するためのコピーを裏で作る
    for (const [at, report] of reports.entries()) if (report.kind === "stopped" && data?.results[at] === "recorded") sessions.carries.make(report.session_id, report.generation);
    // サーバーは、動いていると知ったセッションにだけ、ミッションの証明を発行する
    const started = reports.filter((report, at) => report.kind === "running" && data?.results[at] === "recorded");
    for (const { session_id } of started) sessions.missionTokenKeeper.release(session_id);
    if (started.length > 0) void sessions.followMissions();
    return await finish(failed);
  };
  return {
    steps: { session_instructions: doSessionInstructions, session_reports: doSessionReports },
    due: () => ({ sessionInstructionsDue, sessionReportsDue: sessionContainers.reports().length > 0 }),
    heartbeat: () => ({ terminals: terminals.report() }),
    heard: (response) => {
      if (response.has_session_instructions === true) sessionInstructionsDue = true;
    },
    woken: (type) => {
      if (type === "session") sessionInstructionsDue = true;
    },
    busy: () => browserLinks.busy(),
    close: () => {
      terminals.closeAll();
      editorLinks.closeAll();
      browserLinks.closeAll();
    },
  };
}
