import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex } from "../common.ts";

// ミッションの証明の行（docs/nd-factory/mission-freedom.md の「証明の発行」）。token の値は持たず、秘密の部分の SHA-256 だけを持つ。
// 書くのは apps/api/src/modules/local/mission-tokens.ts だけ

// 同時に通す証明の数。差し替えの途中で前の証明を使っている要求を断らないよう、今の証明と 1 つ前の証明を通す
export const MISSION_TOKENS_KEPT = 2;

// セッションごとに 1 行（USER#<利用者> / MISSION#<セッション>）。証明の token から読める ID だけで引ける鍵にする
export const missionTokenRow = overwriteRow(1, {
  user_id: idOf("usr"),
  session_id: idOf("ses"),
  machine_id: idOf("mch"),
  // 発行したときの、セッションを始めたか再開した時刻。止めて再開した後は、前の証明を通さない
  session_started_at: utcDateTime,
  // 新しい順
  tokens: z.array(z.strictObject({ secret_sha256: sha256Hex, expires_at: utcDateTime })).min(1).max(MISSION_TOKENS_KEPT),
  expire_at: expireAt,
});
export type MissionTokenRow = z.infer<typeof missionTokenRow>;
export const missionTokenKey = (row: Pick<MissionTokenRow, "user_id" | "session_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `MISSION#${row.session_id}` });
export const missionTokenCodec = rowCodec({ latest: { version: 1, schema: missionTokenRow }, writeVersion: 1, keyOf: missionTokenKey });
