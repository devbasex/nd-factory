// 再起動（#1494。docs/nd-factory/detail/session-restarts.md）の決まり。停止から再開までを 1 回の操作で進める。
// 続ける所はサーバーの行の印（restart_at）で、nd ランタイムの止まった知らせを受けたときに、API が再開の指示に替える。
// 行の読み書きと照らしは containers.ts が持ち、ここは何を書くかだけを決める
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";

/** 再起動を受けるか。restarting は同じ指示の 2 回目（何も書かない）、refused は動いていないセッション（409 state_mismatch） */
export function restartStart(row: Pick<SessionContainerRow, "state" | "restart_at">): "start" | "restarting" | "refused" {
  if (row.state === "stopping" && row.restart_at !== undefined) return "restarting";
  return row.state === "running" ? "start" : "refused";
}

/** 再起動の途中か。停止の指示を出してから、止まった知らせを受けるまで */
export const isRestarting = (row: Pick<SessionContainerRow, "state" | "restart_at">): boolean => restartStart(row) === "restarting";

type Stopped = Partial<SessionContainerRow>;
/** 止めた後の再開の照らしの結果。通れば、その時の席のチーム */
export type ResumeCheck = { readonly teamId: string } | { readonly reason: string };

/**
 * 再起動の途中に届いた知らせを当てた後の行の差分。止まった知らせ（state が stopped）でなければそのまま返す（失敗では再開しない）。
 * 止まった知らせなら、照らしが通れば再開の指示（世代を 1 つ進めた start）に替え、断られたら停止中のまま理由（resume_refused）を残す。
 * 渡すシークレットとクラウドの組は行のまま変えない。印（restart_at）は呼び手が同じ書き込みで消す
 */
export function afterRestartStop(row: Pick<SessionContainerRow, "generation">, after: Stopped, check: ResumeCheck, now: string): Stopped {
  if (after.state !== "stopped") return after;
  if ("reason" in check) return { ...after, problem: { code: "resume_refused", text: check.reason } };
  return { ...after, state: "resuming", step: "image", instruction: "start", generation: row.generation + 1, team_id: check.teamId, resumed_at: now, problem: null, confirmed: null, unsaved: null };
}
