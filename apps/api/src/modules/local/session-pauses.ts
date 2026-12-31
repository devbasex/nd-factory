// 一時停止（#1847。docs/nd-factory/session-pause.md）の決まり。動いているコンテナを凍らせ、凍った所から続ける。
// 行の読み書きと照らしは session-containers/ が持ち、ここは何を書くかと、一時停止の間に待たせるものを決める
import { isContainerActive, isPausedContainer, type LocalInputRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import { readContainers } from "./consultations.ts";

type Row = Pick<SessionContainerRow, "state" | "instruction">;
export type PauseKind = "pause" | "unpause";

/** 一時停止を受けられるか。ほかの指示の途中に凍らせると、その指示の知らせを受けられなくなるので、終わるまで断る */
export const canPause = (row: Row): boolean => row.state === "running" && row.instruction === null;

/** 指示を受けるか。same は同じ指示の 2 回目か、もうその状態にある（何も書かない）、refused は受けない状態（409 state_mismatch） */
export function pauseStart(row: Row, kind: PauseKind): "start" | "same" | "refused" {
  const same: readonly Row["state"][] = kind === "pause" ? ["pausing", "paused"] : ["unpausing", "running"];
  if (same.includes(row.state)) return "same";
  return (kind === "pause" ? canPause(row) : row.state === "paused") ? "start" : "refused";
}

type Patch = Pick<SessionContainerRow, "state" | "step" | "problem" | "generation" | "instruction"> & Pick<Partial<SessionContainerRow>, "paused_at">;

/** 指示を残す行の差分。止めるのでも起こし直すのでもないので、待機モードの印や前に止めたときの残りは消さない */
export const pausePatch = (row: Pick<SessionContainerRow, "generation">, kind: PauseKind, now: string): Patch => ({
  state: kind === "pause" ? "pausing" : "unpausing",
  step: null,
  problem: null,
  generation: row.generation + 1,
  instruction: kind,
  ...(kind === "pause" ? { paused_at: now } : {}),
});

/** 一時停止を扱えない nd ランタイムへ渡す状態。知らない値があると、応答の全体を読めない。コンテナは動いていて、送った文も受けるので、動いているとする */
export const stateForRuntime = (state: SessionContainerRow["state"], canRead: boolean): SessionContainerRow["state"] => (!canRead && isPausedContainer({ state }) ? "running" : state);

/** 一時停止の途中か一時停止中のセッション。文・応答の停止を、再開まで渡さない */
export const pausedSessions = async (db: Db, machineId: string): Promise<ReadonlyMap<string, SessionContainerRow>> =>
  new Map((await readContainers(db, machineId)).filter(isPausedContainer).map((row) => [row.session_id, row]));

/** 入力を残してから、一時停止していた間を除いて過ぎた長さ（ミリ秒）。除くのは、最後の一時停止だけ */
export function activeAge({ created_at }: Pick<LocalInputRow, "created_at">, session: Pick<SessionContainerRow, "paused_at" | "unpaused_at"> | undefined, nowMs: number): number {
  const createdMs = Date.parse(created_at);
  const pausedMs = Date.parse(session?.paused_at ?? "");
  const unpausedMs = Date.parse(session?.unpaused_at ?? "");
  // した事が無い（NaN）か、入力が再開より後か、再開していない
  if (!(unpausedMs > createdMs && unpausedMs >= pausedMs)) return nowMs - createdMs;
  return Math.max(0, pausedMs - createdMs) + (nowMs - unpausedMs);
}

/**
 * 承認の回答を、再開まで渡さないセッション。一時停止に加えて、止めている途中・停止中・再開の途中を含む。コンテナが動いていない間に渡すと、
 * PC が渡せなかったと返し、依頼が待ちへ戻る（#3677）。止めるか消すのに失敗したものは、まだ動いていることがあるので含めない
 */
export const isAnswerHeld = (row: Pick<SessionContainerRow, "state" | "step">): boolean =>
  isPausedContainer(row) || row.state === "stopping" || row.state === "stopped" || row.state === "resuming" || (row.state === "failed" && !isContainerActive(row));

/** 承認の回答を、再開まで渡さないセッションの ID */
export const answerHeldSessions = async (db: Db, machineId: string): Promise<ReadonlySet<string>> => new Set((await readContainers(db, machineId)).filter(isAnswerHeld).map((row) => row.session_id));
