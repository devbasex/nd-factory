import { readRow } from "@nd-factory/contracts/row-codec";
import { auditCodec, type AuditRow } from "@nd-factory/contracts/rows/audit";
import type { Id } from "@nd-factory/core/ids";

// 操作の記録の行の読み方。プロジェクトの記録（index.ts）と SaaS 管理の記録（../saas/audit-records.ts）が使う

export function parsed(raw: Readonly<Record<string, unknown>>): AuditRow {
  const read = readRow(auditCodec, raw);
  if (!read.ok) throw new Error(`操作の記録の行の形が合わない: ${read.reason}`);
  return read.row;
}

/** 人か、人の委任の記録の、その人 */
export function userOf({ actor }: AuditRow): Id<"usr"> | null {
  return actor.kind === "human" || actor.kind === "delegation" ? ((actor.user_id as Id<"usr"> | undefined) ?? null) : null;
}
