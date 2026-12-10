import { readRow, type AnyRowCodec, type RowCodec } from "@nd-factory/contracts/row-codec";
import type { Db, RowKey } from "@nd-factory/core/db";
import type { Loaded } from "./writes.ts";

// 強い整合で行を読む。無ければ null。形が合わない行は投げる（要求全体の 503）
export async function load<L>(db: Db, codec: RowCodec<L>, key: RowKey): Promise<Loaded<L> | null> {
  const raw = await db.get("users", key, true);
  if (raw === null) return null;
  const read = readRow(codec as unknown as AnyRowCodec, raw) as ReturnType<typeof readRow<L>>;
  if (!read.ok) throw new Error(`行の形が合わない: ${read.reason}`);
  return { row: read.row, raw, stored: read.stored };
}
