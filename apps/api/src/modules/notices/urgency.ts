import { sessionQueueCodec, sessionQueueKey, type SessionQueue } from "@nd-factory/contracts/rows/local";
import type { NoticeRow } from "@nd-factory/contracts/rows/notices";
import type { Db } from "@nd-factory/core/db";
import { loadApproval, stateOf } from "../decisions/waiting.ts";
import { load } from "../projects/rows.ts";

// 通知が急ぎか（docs/nd-factory/mission-mode.md の「急ぎの判断を見落とさない見せ方」）。急ぎは、依頼を出したキューに、ほかに進められる Issue が 1 つも無いものだけにする。
// 値が足りず決められないもの（キューを読めない・依頼に出した所が無い）は急がない。期限のある依頼は、今の通知の種類に無い

// キューの項目（`ndf supervisor --status`）と実行（`ndf run --status`）のうち、人の答えを待たずに進むものの語
const MOVING_ITEMS = new Set(["running", "queued", "locked", "answered"]);
const MOVING_RUNS = new Set(["running", "queued"]);

const sameRepo = (a: string | undefined, b: string): boolean => a === undefined || a.toLowerCase() === b.toLowerCase();

/** キューに、待っている Issue（owner/name と番号）のほかに進められる Issue が 1 つも無いか。一部を読めなかったキューでは、無いと言えないので偽 */
function nothingElseMoves(queue: SessionQueue, waiting: { readonly repo: string; readonly number: number }): boolean {
  if (queue.unread === true) return false;
  const isWaiting = (github: string | undefined, number: number | null): boolean => number === waiting.number && sameRepo(github, waiting.repo);
  const items = queue.items.filter((item) => MOVING_ITEMS.has(item.result) && !isWaiting(item.github, /^#\d+$/.test(item.name) ? Number(item.name.slice(1)) : null));
  const runs = queue.runs.filter((run) => MOVING_RUNS.has(run.result) && !isWaiting(run.github, run.issue));
  return items.length === 0 && runs.length === 0;
}

/** 通知が今急ぎか。答えを待っている承認の依頼で、出したセッションのキューにほかに進められる Issue が無いときだけ真 */
export async function isUrgent(db: Db, notice: Pick<NoticeRow, "project_id" | "target_id">): Promise<boolean> {
  if (!notice.target_id.startsWith("apr_") || notice.project_id === undefined) return false;
  const approval = (await loadApproval(db, notice.project_id, notice.target_id))?.row;
  if (approval?.state !== "waiting" || approval.origin === undefined || approval.issue === undefined) return false;
  const queue = (await load(db, sessionQueueCodec, sessionQueueKey({ machine_id: approval.origin.machine_id, session_id: approval.origin.container_id }), "local"))?.row.queue;
  if (queue === undefined) return false;
  const at = approval.issue.lastIndexOf("#");
  return nothingElseMoves(queue, { repo: approval.issue.slice(0, at), number: Number(approval.issue.slice(at + 1)) });
}

/** 通知がまだ答えを待つものか。承認の依頼は、答えるか取り消すと待たない。ほかの通知（廃止したスプリント・上限額）は依頼を持たないので、待つものとして数える */
export async function stillWaiting(db: Db, notice: Pick<NoticeRow, "project_id" | "target_id">): Promise<boolean> {
  if (!notice.target_id.startsWith("apr_") || notice.project_id === undefined) return true;
  const approval = (await loadApproval(db, notice.project_id, notice.target_id))?.row;
  return approval !== undefined && stateOf(approval) === "waiting";
}
