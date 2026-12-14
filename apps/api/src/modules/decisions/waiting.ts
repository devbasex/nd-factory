import { approvalCodec, approvalKey, type ApprovalRow } from "@nd-factory/contracts/rows/decisions";
import type { Db, StoredRow } from "@nd-factory/core/db";
import { load } from "../projects/rows.ts";

export const loadApproval = (db: Db, projectId: string, approvalId: string) => load(db, approvalCodec, approvalKey({ project_id: projectId, approval_id: approvalId }), "decisions");

// 待っている依頼。索引は候補を出すだけで、行を強い整合で読み直す（決定 14）
export async function waitingApprovals(db: Db, projectId: string): Promise<ApprovalRow[]> {
  const out: ApprovalRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.queryIndex("decisions", "waiting", { partition: { column: "project_id", value: projectId } }, { startKey });
    const rows = await Promise.all(page.items.map((r) => loadApproval(db, projectId, String(r["approval_id"]))));
    out.push(...rows.flatMap((r) => (r?.row.state === "waiting" ? [r.row] : [])));
    startKey = page.lastKey;
  } while (startKey !== null);
  return out;
}
