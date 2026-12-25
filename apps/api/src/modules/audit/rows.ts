import { readRow } from "@nd-factory/contracts/row-codec";
import { auditCodec, type AuditRow } from "@nd-factory/contracts/rows/audit";
import { sessionContainerKey, sessionNumber } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { readEveryMachine } from "../machines/rows.ts";

// 操作の記録の行の読み方。プロジェクトの記録（index.ts）と SaaS 管理の記録（../saas/audit-records.ts）が使う

export function parsed(raw: Readonly<Record<string, unknown>>): AuditRow {
  const read = readRow(auditCodec, raw);
  if (!read.ok) throw new Error(`操作の記録の行の形が合わない: ${read.reason}`);
  return read.row;
}

/** 人か、人の委任か、人のミッションのセッションの AI の記録の、その人 */
export function userOf({ actor }: AuditRow): Id<"usr"> | null {
  return actor.kind === "human" || actor.kind === "delegation" || actor.kind === "mission" ? ((actor.user_id as Id<"usr"> | undefined) ?? null) : null;
}

/**
 * ミッションの記録の、セッションの ID から短いセッション ID の番号への対応。記録はマシンの ID を持たないので、その人のマシンの下のセッションの行から引く。
 * セッションを削除したか、番号がまだ付いていないものは入らない
 */
export async function missionNumbersOf(db: Db, rows: readonly AuditRow[]): Promise<ReadonlyMap<string, number>> {
  const sessionsOf = new Map<Id<"usr">, Set<Id<"ses">>>();
  for (const row of rows) {
    const userId = userOf(row);
    const sessionId = row.actor.kind === "mission" ? row.actor.session_id : undefined;
    if (userId !== null && sessionId !== undefined) sessionsOf.set(userId, (sessionsOf.get(userId) ?? new Set()).add(sessionId as Id<"ses">));
  }
  const keys = await Promise.all(
    [...sessionsOf].map(async ([userId, sessionIds]) => (await readEveryMachine(db, userId)).flatMap(({ machine_id }) => [...sessionIds].map((session_id) => sessionContainerKey({ machine_id, session_id })))),
  );
  const found = await db.getMany("local", keys.flat(), true, ["session_id", "short_id"]);
  return new Map(
    found.flatMap((raw) => {
      const number = sessionNumber.safeParse(raw["short_id"]);
      return number.success ? [[String(raw["session_id"]), number.data] as const] : [];
    }),
  );
}
