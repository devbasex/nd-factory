import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex, versionlessRow } from "../common.ts";

// 実行の会話の行

// 実行の会話の ID（NDF の `talks` の `session`。Claude Code の会話の ID）。行のキーに入れるので、区切りの # を含まない形に限る
export const talkId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

// 持ち主が進捗のパネルで開いている実行の会話と、最後に読んだ時刻の行（MACHINE#<マシン> / TALK_VIEW。#1458）。開いている間だけ、nd ランタイムにその会話ログを送るよう頼む
export const talkViewRow = overwriteRow(1, { machine_id: idOf("mch"), session_id: idOf("ses"), talk: talkId, viewed_at: utcDateTime, expire_at: expireAt });
export type TalkViewRow = z.infer<typeof talkViewRow>;
export const talkViewKey = (row: Pick<TalkViewRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "TALK_VIEW" });

// 実行の会話ログの位置の桁（バイトの位置が入る）
const TALK_OFFSET_DIGITS = 16;
/** 実行の会話ログのチャンクの行のソートキーの頭（この後ろに位置が付く） */
export const talkChunkPrefix = (sessionId: string, talk: string): string => `TALK#${sessionId}#${talk}#`;
// 実行の会話ログのチャンク（MACHINE#<マシン> / TALK#<セッションの ID>#<会話の ID>#<位置>。#1458）。手元の会話の行とは別に置き、手元の会話を読む所は読まない。
// 作った後に書き換えない。本文はバイト列のまま持つ（会話を加工しない）。次に受ける位置は、最後のチャンクの終わり
export const talkChunkRow = versionlessRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  talk: talkId,
  offset: z.int().min(0),
  length: z.int().min(1),
  sha256: sha256Hex,
  received_at: utcDateTime,
  body: z.instanceof(Uint8Array),
  expire_at: expireAt,
});
export type TalkChunkRow = z.infer<typeof talkChunkRow>;
export const talkChunkKey = (row: Pick<TalkChunkRow, "machine_id" | "session_id" | "talk" | "offset">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${talkChunkPrefix(row.session_id, row.talk)}${String(row.offset).padStart(TALK_OFFSET_DIGITS, "0")}` });
export const talkViewCodec = rowCodec({ latest: { version: 1, schema: talkViewRow }, writeVersion: 1, keyOf: talkViewKey });
export const talkChunkCodec = rowCodec({ latest: { version: 1, schema: talkChunkRow }, writeVersion: 1, keyOf: talkChunkKey });
