import { z } from "zod";
import { flagName } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { rowCodec } from "../row-codec.ts";
import { utcDateTime } from "../values.ts";
import { overwriteRow, type RowKey } from "./common.ts";

// db-saas の行（docs/nd-factory/detail/saas-admin.md の「db-saas の行」）。環境ごとのフィーチャートグルの値を置く。
// フラグの値はどれも 1 つの区切り FLAGS に置き、API の提供者が 1 回の強整合の読みで全部を引く

export const FLAGS_PK = "FLAGS";

// 全体の値（FLAGS / GLOBAL#<名前>）。上書き。その環境のすべての利用者への On か Off
export const globalFlagRow = overwriteRow(1, { name: flagName, on: z.boolean(), updated_at: utcDateTime });
export type GlobalFlagRow = z.infer<typeof globalFlagRow>;
export const globalFlagKey = (row: GlobalFlagRow): RowKey => ({ pk: FLAGS_PK, sk: `GLOBAL#${row.name}` });

// 利用者の値（FLAGS / USER#<利用者>#<名前>）。上書き。その利用者だけの On か Off。チームの段の行は作らない
export const userFlagRow = overwriteRow(1, { name: flagName, user_id: idOf("usr"), on: z.boolean(), updated_at: utcDateTime });
export type UserFlagRow = z.infer<typeof userFlagRow>;
export const userFlagKey = (row: UserFlagRow): RowKey => ({ pk: FLAGS_PK, sk: `USER#${row.user_id}#${row.name}` });

// 新しく足した行で、前の版の行が無いため旧形式の補いを持たない
export const globalFlagCodec = rowCodec({ latest: { version: 1, schema: globalFlagRow }, writeVersion: 1, keyOf: globalFlagKey });
export const userFlagCodec = rowCodec({ latest: { version: 1, schema: userFlagRow }, writeVersion: 1, keyOf: userFlagKey });
