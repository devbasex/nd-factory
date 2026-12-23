import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { overwriteRow, type RowKey } from "../common.ts";

// セッションの短い番号の行

// 短いセッション ID（session-containers.md の「短いセッション ID」）。持ち主ごとの連番で、フロントと会話では S<番号> と書く。
// 一度付けたら変えず、削除したセッションの番号も使い回さない
export const SESSION_NUMBER_MAX = 999_999_999;
export const sessionNumber = z.int().min(1).max(SESSION_NUMBER_MAX);
export const SHORT_SESSION_ID_PATTERN = /^[Ss]([1-9]\d{0,8})$/;
/** 短いセッション ID の書き方（S12） */
export const shortSessionId = (n: number): string => `S${n}`;
/** 書かれた文字が短いセッション ID なら番号、違えば null。小文字の s も受ける */
export function parseShortSessionId(text: string): number | null {
  const found = SHORT_SESSION_ID_PATTERN.exec(text.trim());
  return found === null ? null : Number(found[1]);
}

// 短いセッション ID の採番（USER#<持ち主> / SESSION_NUMBER）。last は最後に付けた番号。減らさないので、削除したセッションの番号を使い回さない。上書き
export const sessionNumberRow = overwriteRow(1, {
  user_id: idOf("usr"),
  last: z.int().min(0).max(SESSION_NUMBER_MAX),
});
export type SessionNumberRow = z.infer<typeof sessionNumberRow>;
export const sessionNumberKey = (row: Pick<SessionNumberRow, "user_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: "SESSION_NUMBER" });
export const sessionNumberCodec = rowCodec({ latest: { version: 1, schema: sessionNumberRow }, writeVersion: 1, keyOf: sessionNumberKey });
