import { z } from "zod";
import { idOf } from "../../ids.ts";
import { sha256Hex } from "../../rows/common.ts";
import { talkId } from "../../rows/local.ts";
import { ownedBy } from "../marks.ts";
import { CHUNK_LIMIT } from "./conversations.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#1458");

export const RUN_TALKS_OPERATIONS = [
  // 持ち主が開いた実行の会話の会話ログを、続きから送る（session-queues.md の「実行の会話の履歴」）。本文は記録に残さない
  self("machine", "machine.run_talk_messages.create", "write"),
] as const;

// ---- 実行の会話の会話ログ（#1458。session-queues.md の「届け方」） ----

// 開いた実行の会話の会話ログの、offset からのチャンク 1 つ（最後の改行まで・CHUNK_LIMIT まで）。body は本文のバイト列の base64。
// offset は、ハートビートの応答の run_talk_viewed が知らせた、サーバーが次に受ける位置から読む
export const runTalkChunkRequest = z.strictObject({
  session_id: idOf("ses"),
  talk: talkId,
  offset: z.int().min(0),
  length: z.int().min(1).max(CHUNK_LIMIT),
  sha256: sha256Hex,
  body: z.string().min(1),
});
export type RunTalkChunkRequest = z.infer<typeof runTalkChunkRequest>;
// stored は受けた。duplicate は同じ位置をもう受けていた。offset_gap は位置がサーバーの次に受ける位置と違う（next_offset から読み直す）。
// closed は、持ち主がその会話を開いていない（読み続けない）
export const runTalkChunkResponse = z.strictObject({ result: z.enum(["stored", "duplicate", "offset_gap", "closed"]), next_offset: z.int().min(0), request_interval_seconds: requestIntervalSeconds });
export type RunTalkChunkResponse = z.infer<typeof runTalkChunkResponse>;
