import { readRow } from "@nd-factory/contracts/row-codec";
import { sessionContainerKey, sessionNumberCodec, sessionNumberKey, type SessionContainerRow, type SessionNumberRow } from "@nd-factory/contracts/rows/local";
import { cond, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";

// 短いセッション ID の採番（docs/nd-factory/detail/session-containers.md の「短いセッション ID」）。持ち主ごとに 1 つの行（USER#<持ち主> / SESSION_NUMBER）が
// 最後に付けた番号を持ち、付けるたびに読んだ値を条件に進める。減らさないので、削除したセッションの番号は使い回さない

/** 持ち主の採番の行を強整合で読む。無ければ null（まだ 1 つも付けていない）。読めない行は投げる（番号を 0 からやり直して重ねない） */
export async function readSessionNumber(db: Db, userId: string): Promise<SessionNumberRow | null> {
  const raw = await db.get("local", sessionNumberKey({ user_id: userId }), true);
  if (raw === null) return null;
  const read = readRow(sessionNumberCodec, raw);
  if (!read.ok) throw new Error(`短いセッション ID の採番の行を読めない（${read.reason}）`);
  return read.row;
}

/** 次に付ける番号 */
export const nextSessionNumber = (before: SessionNumberRow | null): number => (before?.last ?? 0) + 1;

/**
 * 最後に付けた番号を last へ進める書き込み。読んだときのままであることを条件にし、並んだ採番の片方だけを通す。
 * onConflict は、ハンドラーを呼び直して読み直す操作では rebuild、ハートビートの補いでは fail（次の回に続ける）
 */
export function sessionNumberWrite(userId: string, before: SessionNumberRow | null, last: number, onConflict: "rebuild" | "fail"): TransactItem {
  if (before === null) return putIfAbsent({ table: "local", item: rowToCreate(sessionNumberCodec, { version: 1, user_id: userId, last }), onConflict });
  return {
    table: "local",
    op: "update",
    key: sessionNumberKey({ user_id: userId }),
    update: [{ kind: "set", path: "last", value: last }, { kind: "increment", path: "version", by: 1 }],
    condition: cond.and(cond.exists("pk"), cond.eq("version", before.version)),
    onConflict,
  };
}

/**
 * まだ番号の無いセッション（短いセッション ID より前に作ったもの）へ、作った順に番号を付ける書き込み。無ければ空。
 * コンテナの行は、番号がまだ無いことを条件にする（並んだ補いで、付けた番号を変えない）
 */
export function backfillWrites(userId: string, before: SessionNumberRow | null, rows: readonly SessionContainerRow[]): readonly TransactItem[] {
  const missing = rows.filter((row) => row.short_id === undefined).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.session_id.localeCompare(b.session_id));
  if (missing.length === 0) return [];
  const first = nextSessionNumber(before);
  const containers = missing.map(
    (row, index): TransactItem => ({
      table: "local",
      op: "update",
      key: sessionContainerKey(row),
      update: [{ kind: "set", path: "short_id", value: first + index }, { kind: "increment", path: "version", by: 1 }],
      condition: cond.and(cond.exists("pk"), cond.notExists("short_id")),
      onConflict: "fail",
    }),
  );
  return [...containers, sessionNumberWrite(userId, before, first + missing.length - 1, "fail")];
}
