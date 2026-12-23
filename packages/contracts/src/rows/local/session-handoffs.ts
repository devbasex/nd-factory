import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { githubRepo, utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex } from "../common.ts";

// 前のセッションから続けるための、引継ぎ文書の行

// ---- 前のセッションから続ける（#1162）で、始めるときに選ぶ引継ぎ文書 ----

// 引継ぎ文書の名前（ファイル名から .md を除いたもの）。clone の .ndf/handoff/ の直下に置くので、区切りと「.」で始まる名前を持たない
export const handoffName = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/);
// 始めるときに選んだ、前のセッションの引継ぎ文書
export const continueFrom = z.strictObject({ session_id: idOf("ses"), name: handoffName });
export type ContinueFrom = z.infer<typeof continueFrom>;

// ---- 前のセッションから続ける（#1162。docs/nd-factory/detail/session-handoffs.md の「前のセッションから続ける」） ----

// 1 セッションの写しの数と、1 つの本文の大きさ（UTF-8 のバイト）。NDF の引継ぎ文書の上限（16,000 バイト）より大きく取る
export const SESSION_HANDOFFS_MAX = 16;
export const SESSION_HANDOFF_BODY_MAX = 64 * 1024;
export const SESSION_HANDOFF_PURPOSE_MAX = 500;
// 一覧で返す写しの数
export const SESSION_HANDOFFS_LIST_MAX = 20;
// UTF-8 のバイトで数える。フロントも読むので node: の組み込みを使わない
export const handoffBody = z.string().refine((s) => new TextEncoder().encode(s).length <= SESSION_HANDOFF_BODY_MAX, { message: `本文は ${SESSION_HANDOFF_BODY_MAX} バイトまで` });
// 頭書きの purpose と written_at。読めなければ null
export const handoffFacts = z.strictObject({
  repository: githubRepo,
  name: handoffName,
  purpose: z.string().min(1).max(SESSION_HANDOFF_PURPOSE_MAX).nullable(),
  written_at: utcDateTime.nullable(),
});
export type HandoffFacts = z.infer<typeof handoffFacts>;

// 引継ぎ文書の写しの行（MACHINE#<マシン> / HANDOFF#<セッションの ID>#<名前>）。セッションと文書ごとに最新の 1 つを丸ごと上書きする。
// 正本はコンテナの中の文書で、前のコンテナが止まっているか別のマシンにあっても渡すために持つ。最後に届いてから 30 日で消え、セッションを削除すると消す
export const sessionHandoffRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  ...handoffFacts.shape,
  body: handoffBody,
  sha256: sha256Hex,
  received_at: utcDateTime,
  expire_at: expireAt,
});
export type SessionHandoffRow = z.infer<typeof sessionHandoffRow>;
export const sessionHandoffPrefix = (sessionId: string): string => `HANDOFF#${sessionId}#`;
export const sessionHandoffKey = (row: Pick<SessionHandoffRow, "machine_id" | "session_id" | "name">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${sessionHandoffPrefix(row.session_id)}${row.name}` });
export const sessionHandoffCodec = rowCodec({ latest: { version: 1, schema: sessionHandoffRow }, writeVersion: 1, keyOf: sessionHandoffKey });
