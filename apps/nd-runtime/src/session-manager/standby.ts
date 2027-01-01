import { versionRestartAsks } from "@nd-factory/contracts/ndf-run";
import { utcDateTime } from "@nd-factory/contracts/values";
import { exitCodeOf, SCRIPT, type SessionManager, sessionNames, START_MS } from "../session-containers.ts";
import type { CommandResult } from "../command.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";
import type { InstructionQueue } from "./queue.ts";

// バトラーの立て直しと待機モード（docs/nd-factory/detail/decisions.md の「バトラーに替える」、session-restarts.md の「待機モード」）

/** バトラーの立て直しが続けて何回失敗したら、記録に残すか */
const BUTLER_FAILURES_TO_REPORT = 3;
/** 待機モードに入る手順を待つ長さ。引継ぎ（150 秒）と、バトラーと計画の停止が収まる長さにする */
const STANDBY_MS = 5 * 60_000;
/** 待機モードから戻す手順が続けて何回失敗したら、記録に残すか */
const WAKE_FAILURES_TO_REPORT = 3;
// 待機モードの手順と、バトラーを立て直す手順が、入った時刻を出す行の頭（session.sh の standby・butler。session-restarts.md の「待機モード」）
const STANDBY_PREFIX = "standby_at: ";
/** 手順の出力の「standby_at: <時刻>」の行から、待機モードに入った時刻。無ければ null */
function standbyAtOf(stdout: string): string | null {
  const line = stdout.split("\n").find((l) => l.startsWith(STANDBY_PREFIX));
  const at = line?.slice(STANDBY_PREFIX.length).trim();
  return at !== undefined && utcDateTime.safeParse(at).success ? at : null;
}

/** バトラーを立てられない理由が NDF のメジャーバージョンの違いのときの、session.sh の `butler` の終了コードと、2 つのバージョンを出す行の頭 */
const VERSION_MIXED_CODE = 23;
const VERSION_MIXED_LINE = /^version_mixed: (\d+) (\d+)$/m;
/** NDF のメジャーバージョンの違い。running は動いている中継、current は今入っている NDF */
type MixedVersions = { readonly running: number; readonly current: number };
/** バトラーの立て直しの失敗が、メジャーバージョンの違いによるものか。ほかの失敗なら null */
function mixedVersionsOf(result: CommandResult | null): MixedVersions | null {
  const found = result?.code === VERSION_MIXED_CODE ? VERSION_MIXED_LINE.exec(result.stdout) : null;
  return found === null ? null : { running: Number(found[1]), current: Number(found[2]) };
}
/** バトラーの立て直しが続けて失敗した様子。kind は失敗の種類で、替わったら数え直す。asked は、再起動を聞く手順が済んだか、askFailures はその手順が続けて失敗した数 */
type ButlerFailures = { readonly kind: string; readonly count: number; readonly asked: boolean; readonly askFailures: number };

/** バトラーと待機モード */
export function createStandbys(deps: ManagerDeps, { run, isPaused, patrolFailed }: SessionHost, { settled }: InstructionQueue) {
  const { machineId, signal } = deps;
  /** バトラーの立て直しを打っている途中のセッション */
  const keepingButlers = new Set<string>();
  /** セッションごとの、バトラーの立て直しの続いた失敗 */
  const butlerFailures = new Map<string, ButlerFailures>();
  /** 待機モードにいるセッションの、入った時刻（null は入っていない）。手順の出力で確かめたセッションだけを持つ */
  const standbys = new Map<string, string | null>();
  /** 待機モードに入れるか戻す手順を打っている途中のセッション */
  const standingBy = new Set<string>();
  /** 戻すことを頼まれ、まだ戻せていないセッションと、続けて失敗した数 */
  const wakes = new Map<string, number>();
  /** 最後に見たときに一時停止で凍っていたセッション。手順を打たず、覚えた印を残す */
  let paused: ReadonlySet<string> = new Set();

  // ---- バトラー ----

  /** 再起動するかを持ち主に 1 回だけ聞く。重ねないことは手順（ask-restart）が作業場所の印で見るので、nd ランタイムが起き直した後に打ってもよい */
  const askRestart = async (sessionId: string, { running, current }: MixedVersions): Promise<void> => {
    const args = ["exec", "-i", sessionNames(sessionId, machineId).container, ...SCRIPT, "ask-restart", String(running), String(current)];
    const result = await run(args, START_MS, undefined, undefined, JSON.stringify(versionRestartAsks(running, current))).catch(() => null);
    const failures = butlerFailures.get(sessionId);
    if (failures === undefined || signal?.aborted === true) return;
    if (result?.code === 0) {
      butlerFailures.set(sessionId, { ...failures, asked: true });
      return;
    }
    const askFailures = failures.askFailures + 1;
    butlerFailures.set(sessionId, { ...failures, askFailures });
    if (askFailures === BUTLER_FAILURES_TO_REPORT) deps.onProblem("session_restart_not_asked", { session_id: sessionId, ...exitCodeOf(result) });
  };

  /** バトラーの立て直しの失敗を数える。続いたら記録に残し、メジャーバージョンの違いなら、依頼を出せるまで再起動を聞く */
  const butlerFailed = async (sessionId: string, result: CommandResult | null): Promise<void> => {
    const mixed = mixedVersionsOf(result);
    const kind = mixed === null ? "other" : `${mixed.running} ${mixed.current}`;
    const before = butlerFailures.get(sessionId);
    const failures = before?.kind === kind ? { ...before, count: before.count + 1 } : { kind, count: 1, asked: false, askFailures: 0 };
    butlerFailures.set(sessionId, failures);
    if (failures.count === BUTLER_FAILURES_TO_REPORT) {
      if (mixed === null) deps.onProblem("session_butler_not_started", { session_id: sessionId, ...exitCodeOf(result) });
      else deps.onProblem("session_butler_version_mixed", { session_id: sessionId, ...exitCodeOf(result), running_major: mixed.running, current_major: mixed.current });
    }
    if (mixed !== null && failures.count >= BUTLER_FAILURES_TO_REPORT && !failures.asked) await askRestart(sessionId, mixed);
  };

  const keepButler = async (sessionId: string): Promise<void> => {
    keepingButlers.add(sessionId);
    // 始める・止める途中の手順と重ねない
    await settled(sessionId);
    const result = await run(["exec", sessionNames(sessionId, machineId).container, ...SCRIPT, "butler"], START_MS).catch(() => null);
    if (result?.code === 0) {
      keepingButlers.delete(sessionId);
      butlerFailures.delete(sessionId);
      // 待機モードの印のあるセッションでは、立て直さずに入った時刻を出す
      if (!standingBy.has(sessionId)) standbys.set(sessionId, standbyAtOf(result.stdout));
      return;
    }
    try {
      if (signal?.aborted !== true && !(await isPaused(sessionId))) await butlerFailed(sessionId, result);
    } finally {
      keepingButlers.delete(sessionId);
    }
  };

  // ---- 待機モード ----

  const enterStandby = async (sessionId: string): Promise<void> => {
    standingBy.add(sessionId);
    try {
      // 始める・止める途中の手順と重ねない
      await settled(sessionId);
      const result = await run(["exec", sessionNames(sessionId, machineId).container, ...SCRIPT, "standby"], STANDBY_MS).catch(() => null);
      const at = result?.code === 0 ? standbyAtOf(result.stdout) : null;
      if (at !== null) {
        standbys.set(sessionId, at);
        deps.onReport();
      } else if (result?.code !== 0 && result?.code !== 3) await patrolFailed(sessionId, "session_standby_not_entered", result);
    } finally {
      standingBy.delete(sessionId);
    }
    // 入れる途中に人が文を送っていれば、続けて戻す
    if (wakes.has(sessionId)) await wakeUp(sessionId);
  };

  const wakeUp = async (sessionId: string): Promise<void> => {
    standingBy.add(sessionId);
    const result = await run(["exec", sessionNames(sessionId, machineId).container, ...SCRIPT, "wake"], START_MS).catch(() => null);
    standingBy.delete(sessionId);
    if (result?.code === 0) {
      wakes.delete(sessionId);
      standbys.set(sessionId, null);
      deps.onReport();
      return;
    }
    if (signal?.aborted === true || (await isPaused(sessionId))) return;
    const failures = (wakes.get(sessionId) ?? 0) + 1;
    wakes.set(sessionId, failures);
    if (failures === WAKE_FAILURES_TO_REPORT) deps.onProblem("session_standby_not_woken", { session_id: sessionId, ...exitCodeOf(result) });
  };

  const keepButlers: SessionManager["keepButlers"] = (sessions) => {
    paused = new Set(sessions.flatMap((s) => (s.state === "paused" ? [s.session_id] : [])));
    for (const { session_id, state } of sessions) {
      if (state === "paused") continue;
      if (state !== "running") {
        butlerFailures.delete(session_id);
        // 止まったセッションの印は、再開の手順が消す
        standbys.delete(session_id);
        wakes.delete(session_id);
      } else if (standingBy.has(session_id) || keepingButlers.has(session_id)) continue;
      else if (wakes.has(session_id)) void wakeUp(session_id);
      else void keepButler(session_id);
    }
  };

  const standby = (sessionId: string): void => {
    if (standingBy.has(sessionId) || (standbys.get(sessionId) ?? null) !== null) return;
    void enterStandby(sessionId);
  };
  const wake = (sessionId: string): void => {
    if (standbys.get(sessionId) === null && !standingBy.has(sessionId)) return;
    wakes.set(sessionId, wakes.get(sessionId) ?? 0);
    // 一時停止の間は打たず、戻した後の `keepButlers` で戻す
    if (!standingBy.has(sessionId) && !paused.has(sessionId)) void wakeUp(sessionId);
  };

  return {
    keepButlers,
    standby,
    wake,
    /** 待機モードに入った時刻。入っていなければ null、手順の出力で確かめる前なら undefined */
    standbyAt: (sessionId: string): string | null | undefined => standbys.get(sessionId),
  };
}
export type Standbys = ReturnType<typeof createStandbys>;
