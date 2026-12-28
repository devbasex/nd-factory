// 再起動（#1494。docs/nd-factory/detail/session-restarts.md）の決まり。停止から再開までを 1 回の操作で進める。
// 続ける所はサーバーの行の印（restart_at）で、nd ランタイムの止まった知らせを受けたときに、API が再開の指示に替える。
// 行の読み書きと照らしは session-containers/ が持ち、ここは何を書くかだけを決める
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";

/** 再起動を受けるか。restarting は同じ指示の 2 回目（何も書かない）、refused は動いても一時停止してもいないセッション（409 state_mismatch） */
export function restartStart(row: Pick<SessionContainerRow, "state" | "restart_at">): "start" | "restarting" | "refused" {
  if (row.state === "stopping" && row.restart_at !== undefined) return "restarting";
  return row.state === "running" || row.state === "paused" ? "start" : "refused";
}

/** 再起動の途中か。停止の指示を出してから、止まった知らせを受けるまで */
export const isRestarting = (row: Pick<SessionContainerRow, "state" | "restart_at">): boolean => restartStart(row) === "restarting";

/** 再起動の途中に停止を押されて、再開を取りやめたか。止まるまでの間も行の理由に残す */
export const isRestartCancelled = (row: Pick<SessionContainerRow, "state" | "problem">): boolean => row.state === "stopping" && row.problem?.code === "restart_cancelled";

/** 取りやめを残す行の理由 */
export const RESTART_CANCELLED = { code: "restart_cancelled", text: "" } as const;

type Stopped = Partial<SessionContainerRow>;
/** 止めた後の再開の照らしの結果。通れば、その時の席のチーム */
export type ResumeCheck = { readonly teamId: string } | { readonly reason: string };

/**
 * 再起動の途中に届いた知らせを当てた後の行の差分。止まった知らせ（state が stopped）でなければそのまま返す（失敗では再開しない）。
 * 止まった知らせなら、照らしが通れば再開の指示（世代を 1 つ進めた start）に替え、断られたら停止中のまま理由（resume_refused）を残す。
 * 渡すシークレットとクラウドの組は行のまま変えない。印（restart_at）は、state の変わる差分なら呼び手が同じ書き込みで消す
 */
export function afterRestartStop(row: Pick<SessionContainerRow, "generation">, after: Stopped, check: ResumeCheck, now: string): Stopped {
  if (after.state !== "stopped") return after;
  if ("reason" in check) return { ...after, problem: { code: "resume_refused", text: check.reason } };
  return { ...after, state: "resuming", step: "image", instruction: "start", generation: row.generation + 1, team_id: check.teamId, resumed_at: now, problem: null, confirmed: null, unsaved: null };
}

/**
 * 再起動が再開まで進まずに終わったときの、ログに残す理由（取りやめ restart_cancelled・止める指示の失敗 stop_failed・再開の断り resume_refused）。
 * 再開の指示に替わったか、途中の知らせか、再起動でなければ null。detail は断った理由のコードだけにし、コマンドの出力は載せない
 */
export function restartEnd(row: Pick<SessionContainerRow, "state" | "problem" | "restart_at">, after: Stopped): { readonly reason: string; readonly detail?: string } | null {
  if ((!isRestarting(row) && !isRestartCancelled(row)) || (after.state !== "stopped" && after.state !== "failed") || !after.problem) return null;
  const { code, text } = after.problem;
  return { reason: code, ...(code === "resume_refused" ? { detail: text } : {}) };
}
