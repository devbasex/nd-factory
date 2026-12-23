import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex, versionlessRow } from "../common.ts";
import { ownerName } from "./shared.ts";

// マシンの登録と、止めたキーの行

// コマンド 1 つの登録（USER#<持ち主> / REGISTRATION#<マシン>）。上書き。フロントが作り、期限の後に TTL で消える（machine-setup.md の「コマンド 1 つの登録」）。
// マシンの ID は作るときに決め、登録が終わればその ID でマシンの行を作る（更新では今のマシンの ID を existing_machine_id に持つ）。
// 状態: 待っている waiting → 見つかった found → 登録した confirmed・更新した updated。断った declined・確認コードを 3 回違えた failed で閉じる。
// 登録コードと確認コードは要約値だけを持つ
export const registrationState = z.enum(["waiting", "found", "confirmed", "updated", "declined", "failed"]);
export type RegistrationState = z.infer<typeof registrationState>;
// 登録するマシンの OS（フロントが案内を変える）
export const machineOs = z.enum(["macos", "linux", "wsl"]);
export type MachineOs = z.infer<typeof machineOs>;
// 確認コードを違えてよい回数
export const CONFIRM_ATTEMPTS_MAX = 3;
// 登録を案内しているセッション。machine_id は、そのセッションが動いているマシン
export const registrationGuide = z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses") });
export const registrationRow = overwriteRow(1, {
  user_id: idOf("usr"),
  machine_id: idOf("mch"),
  code_sha256: sha256Hex,
  confirm_sha256: sha256Hex,
  state: registrationState,
  // 登録コードを作った時点の、持ち主の呼び名
  owner_name: ownerName,
  // 見つかった後の値。端末キーのフィンガープリント・マシンの名前・OS
  fingerprint: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(64).optional(),
  os: machineOs.optional(),
  // 登録済みのマシンで打ったときの、そのマシンの ID
  existing_machine_id: idOf("mch").optional(),
  // ミッションのセッションの会話の案内から始めた登録の、そのセッション。最初につながったとき、その会話へ知らせる（machine-setup.md の「会話の案内で PC を追加する」）
  guide: registrationGuide.optional(),
  failed_attempts: z.int().min(0).max(CONFIRM_ATTEMPTS_MAX),
  expires_at: utcDateTime,
  created_at: utcDateTime,
  expire_at: expireAt,
});
export type RegistrationRow = z.infer<typeof registrationRow>;
export const registrationKey = (row: Pick<RegistrationRow, "user_id" | "machine_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `REGISTRATION#${row.machine_id}` });

// 止めたキー（MACHINEKEY#<フィンガープリント> / RETIRED）。作った後に書き換えず、消さない。すべての利用者のマシンで 1 つのキーに 1 行。
// だれの・いつの・なぜの止めたキーかは、持ち主を消した後も残る行なので持たない（machine-security.md の「止めたキー」）
export const retiredKeyRow = versionlessRow(1, {
  fingerprint: z.string().min(1).max(128),
});
export type RetiredKeyRow = z.infer<typeof retiredKeyRow>;
export const retiredKeyKey = (row: Pick<RetiredKeyRow, "fingerprint">): RowKey => ({ pk: `MACHINEKEY#${row.fingerprint}`, sk: "RETIRED" });
export const registrationCodec = rowCodec({ latest: { version: 1, schema: registrationRow }, writeVersion: 1, keyOf: registrationKey });
export const retiredKeyCodec = rowCodec({ latest: { version: 1, schema: retiredKeyRow }, writeVersion: 1, keyOf: retiredKeyKey });
