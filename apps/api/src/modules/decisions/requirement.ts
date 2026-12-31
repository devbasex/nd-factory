import type { ApprovalMaterial, ApprovalRow } from "@nd-factory/contracts/rows/decisions";
import type { Db } from "@nd-factory/core/db";
import { readMaterial } from "./material.ts";
import { approvalsOf, humanApprovalOf } from "./waiting.ts";

// 要求の承認の取り直し（docs/nd-factory/detail/decisions.md の「要求の承認の資料」、#2560）

/** 要求の承認の条件を写す先。ownerId は依頼を出したマシンの持ち主 */
type Asked = { readonly projectId: string; readonly issue: string; readonly ownerId: string };

/** 持ち主だけが読める承認の条件は、同じ持ち主の依頼にだけ写す（ほかの人へ、中身もあることも伝えない） */
const mayCopy = (row: ApprovalRow, ownerId: string): boolean => row.owner_only !== true || row.origin?.owner_id === ownerId;

/** 同じ Issue の要求の承認のうち、人が最後に承認したものの資料。無ければ null */
async function lastApprovedMaterial(db: Db, { projectId, issue, ownerId }: Asked): Promise<ApprovalMaterial | null> {
  const rows = (await approvalsOf(db, projectId)).filter((row) => row.gate === "requirement" && row.issue?.toLowerCase() === issue.toLowerCase() && mayCopy(row, ownerId));
  const approved = (await Promise.all(rows.map((row) => humanApprovalOf(db, row)))).flatMap((answer) => answer ?? []);
  const [last] = approved.sort((a, b) => Date.parse(b.answered_at) - Date.parse(a.answered_at));
  return last === undefined ? null : await readMaterial(db, last.parent_id);
}

/**
 * 要求の承認の資料に、前に人が承認した受け入れ条件を入れる。NDF が知らせた値より、承認の記録を採る。
 * 前の承認が無いか、その資料が受け入れ条件を持たなければ、元の資料のまま。前の資料で条件が切れていれば、切れたことも写す
 */
export async function withApprovedCriteria(db: Db, asked: Asked, material: ApprovalMaterial): Promise<ApprovalMaterial> {
  const last = await lastApprovedMaterial(db, asked);
  if (last?.acceptance_criteria === undefined) return material;
  const truncated = material.truncated.filter((name) => name !== "approved_criteria");
  return { ...material, approved_criteria: last.acceptance_criteria, truncated: last.truncated.includes("acceptance_criteria") ? [...truncated, "approved_criteria"] : truncated };
}
