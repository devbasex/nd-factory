import { type DiagnosisAsk, diagnosisAsksOf, type DiagnosisOutcome, rangeOf, writeDiagnosisOutcome } from "../../diagnosis.ts";
import { readDiagnosedStatus, readLastTrouble, readShownLines } from "../../diagnosis-reading.ts";
import { failureNameOf } from "../../logs.ts";
import { joinedScreen, readStoppedSession } from "../../stopped-session.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";

type SessionAsk = Extract<DiagnosisAsk, { command: "session" }>;

/** 覚えた読んでよい相手を使う長さ。過ぎると、その間に変わったプロジェクトの割り当てを知りようが無い */
const READABLE_KEEP_MS = 24 * 3_600_000;

/** セッションの中の `nd-diagnose` の依頼（docs/nd-factory/runtime-log-reading.md と stopped-session-reading.md）。そのセッションに出してよいものだけを書き戻す */
export function createArea({ base: { dir, initial, io, keep, logger, machineId, now, signal }, featureFlags, sessions: { manager } }: RunContext): RunArea {
  /** 最後に受けたトグルの値。起きてから最初のハートビートが通るまでも使えるよう、状態ディレクトリに覚える */
  let isEnabled = initial.self_diagnosis === true;
  let readsSessions = initial.stopped_session_reading === true;
  /** 最後に受けた、セッションごとの読んでよい相手。サーバーにつながらない間も使う */
  let readable = initial.readable_sessions;
  keep(() => ({ self_diagnosis: isEnabled, stopped_session_reading: readsSessions, ...(readable === undefined ? {} : { readable_sessions: readable }) }));
  // 出す行の値に混ざっていれば伏せる。状態ディレクトリはホームの下にあるので、先に伏せる
  const hidden = [machineId, new URL(initial.api).host, dir, io.home];

  /** 使ったことをログに残す。書けなければ偽。1 分に 1 回までの間引き（base の log）は通さない */
  const record = (ask: Exclude<DiagnosisAsk, SessionAsk>, session_id: string, at: number): boolean => {
    const { command } = ask;
    logger.info("diagnosis_read", { session_id, command, ...(command === "logs" ? rangeOf(ask, at) : {}) });
    return !logger.failed();
  };

  /** 読んでよい相手の ID。一覧に無いか、一覧が古ければ null。認可は API が一覧で決めている */
  const targetOf = (short: string, readerId: string): string | null => {
    if (readable === undefined || Math.abs(now() - readable.at) > READABLE_KEEP_MS) return null;
    const found = readable.of.find(({ session_id }) => session_id === readerId)?.sessions.find(({ short_id }) => `S${short_id}` === short);
    return found?.session_id ?? null;
  };

  /** 止まったセッションの状態と端末。読む前に相手を決め、一覧に無ければコンテナに触れない */
  const readSession = async (target: string): Promise<DiagnosisOutcome> => {
    const { sessions } = await manager.state();
    if (sessions === undefined) return { result: "failed", reason: "docker_unavailable" };
    const read = await readStoppedSession({
      container: sessions.find(({ session_id }) => session_id === target)?.state ?? "absent",
      start: manager.startOf(target),
      lastTrouble: await readLastTrouble(dir, target, hidden),
      run: (command) => manager.runnerOf(target, command),
      mask: async () => await manager.screenMask(target, joinedScreen),
    });
    return read === "started" ? { result: "started" } : { result: "session", session: read };
  };

  const answerSession = async ({ short_id }: SessionAsk, readerId: string): Promise<DiagnosisOutcome> => {
    if (!readsSessions) return { result: "disabled" };
    const target = targetOf(short_id, readerId);
    const outcome: DiagnosisOutcome = target === null ? { result: "not_found" } : await readSession(target);
    if (outcome.result === "failed") return outcome;
    logger.info("session_screen_read", { reader_id: readerId, target_id: target ?? "", outcome: outcome.result === "session" ? "read" : outcome.result });
    return logger.failed() ? { result: "log_unwritable" } : outcome;
  };

  const answer = async (ask: DiagnosisAsk, containerId: string): Promise<DiagnosisOutcome> => {
    try {
      if (ask.command === "session") return await answerSession(ask, containerId);
      if (!isEnabled) return { result: "disabled" };
      // 範囲の終わりは記録より前にし、この依頼の記録を結果に混ぜない
      const at = now();
      if (!record(ask, containerId, at)) return { result: "log_unwritable" };
      if (ask.command === "status") return { result: "status", status: await readDiagnosedStatus(dir, machineId, containerId) };
      return { result: "logs", page: await readShownLines(dir, rangeOf(ask, at), { containerId, hidden }) };
    } catch (error) {
      return { result: "failed", reason: failureNameOf(error) };
    }
  };

  return {
    answersWhilePaused: true,
    // ハートビートを受けた後に、状態ディレクトリへ残る
    heard: ({ readable_sessions }) => {
      isEnabled = featureFlags.isOn("self_diagnosis");
      readsSessions = featureFlags.isOn("stopped_session_reading");
      // 一覧を載せない応答では、前に受けたものを残す
      if (readable_sessions !== undefined) readable = { at: now(), of: readable_sessions };
    },
    // 1 回の見回りで 1 つのセッションにつき 1 件だけ。書き戻すまで次の見回りは始まらないので、重ねて処理しない
    readRequests: async (reading, place) => {
      const [ask] = diagnosisAsksOf(reading);
      if (ask !== undefined) await writeDiagnosisOutcome(place, ask.request_id, await answer(ask, reading.container_id), signal);
      return false;
    },
  };
}
