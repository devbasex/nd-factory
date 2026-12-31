import { mfaMethodCodec, type MfaMethodRow, mfaSummaryCodec, mfaSummaryKey, type MfaSummaryRow } from "@nd-factory/contracts/rows/mfa";
import { type ConflictRule, putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { load, loadAll, type Loaded } from "../projects/rows.ts";

// 手段の行と、まとめの行（docs/nd-factory/mfa.md の「保存する行」）。
// 手段を足す・消す書き込みは、必ずまとめの行も書き換える。まとめの行の版が、同時に届いた追加と削除を 1 つずつにする

/** その人の手段の全部。前の URL で登録したパスキーも含む */
export const methodsOf = (db: Db, userId: string): Promise<Loaded<MfaMethodRow>[]> => loadAll(db, mfaMethodCodec, `USER#${userId}`, "MFA#", "users");

export const summaryOf = (db: Db, userId: string): Promise<Loaded<MfaSummaryRow> | null> => load(db, mfaSummaryCodec, mfaSummaryKey({ user_id: userId }), "users");

/** まとめの行を書き換える件。読んだときに無ければ作る */
export function summaryWrite(userId: string, read: Loaded<MfaSummaryRow> | null, change: Partial<MfaSummaryRow>, onConflict: ConflictRule): TransactItem {
  if (read !== null) return replaceRead({ table: "users", codec: mfaSummaryCodec, read, next: { ...read.row, ...change }, onConflict });
  const empty = { user_id: userId, version: 1, method_count: 0, failed_codes: 0, codes_locked_until: null, recovery_code_hashes: [], last_change: null };
  return putIfAbsent({ table: "users", item: rowToCreate(mfaSummaryCodec, { ...empty, ...change }), onConflict });
}
