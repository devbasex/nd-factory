import { approvalCodec, approvalKey, type ApprovalRow, openApprovalCodec, openApprovalKey, type OpenApprovalRow } from "@nd-factory/contracts/rows/decisions";
import type { Db, StoredRow } from "@nd-factory/core/db";
import { load, type Loaded } from "../projects/rows.ts";

export const loadApproval = (db: Db, projectId: string, approvalId: string) => load(db, approvalCodec, approvalKey({ project_id: projectId, approval_id: approvalId }), "decisions");

/** 依頼の今の状態。廃止したスプリントの依頼（origin が無い）は、待っている実行がもう無いので、答える前のものも取り消しとして見せる（#632） */
export const stateOf = (row: ApprovalRow): ApprovalRow["state"] => (row.origin === undefined && row.state === "waiting" ? "canceled" : row.state);

// 待っている依頼。索引は候補を出すだけで、行を強い整合で読み直す（決定 14）
export async function waitingApprovals(db: Db, projectId: string): Promise<ApprovalRow[]> {
  const out: ApprovalRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.queryIndex("decisions", "waiting", { partition: { column: "project_id", value: projectId } }, { startKey });
    const rows = await Promise.all(page.items.map((r) => loadApproval(db, projectId, String(r["approval_id"]))));
    out.push(...rows.flatMap((r) => (r !== null && stateOf(r.row) === "waiting" ? [r.row] : [])));
    startKey = page.lastKey;
  } while (startKey !== null);
  return out;
}

/** まだその承認を待っているか。印の行が今も同じ依頼を指している */
export async function sessionWaits(db: Db, row: ApprovalRow): Promise<Loaded<OpenApprovalRow> | null> {
  if (row.origin === undefined) return null;
  const open = await load(db, openApprovalCodec, openApprovalKey({ ...row.origin, digest: row.material_digest }), "decisions");
  return open?.row.approval_id === row.approval_id ? open : null;
}
