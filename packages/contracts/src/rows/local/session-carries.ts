import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, expireAtSeconds, overwriteRow, type RowKey } from "../common.ts";
import { PURGE_PENDING } from "./purges.ts";

// 再開用のコピーの行（docs/nd-factory/session-move.md の「サービスの側」）。中身の形は session-carry.ts で、暗号文の中にだけある。
// ファイルの名前と中身・送り先と受け取り先の URL は持たない。読み書きは apps/api/src/modules/local/session-carries.ts

// コピーを置いておく長さ。過ぎたら受け取り先を渡さず、定期ジョブが置き場の中身と行を消す
export const SESSION_CARRY_KEEP_MS = 72 * 60 * 60 * 1000;
// 行の TTL は、置いておく長さの 1 日後にする。定期ジョブより先に行が消えると、置き場の中身を行から引けない
const ROW_GRACE_MS = 24 * 60 * 60 * 1000;
export const sessionCarryDeadlineMs = (row: { readonly created_at: string }): number => Date.parse(row.created_at) + SESSION_CARRY_KEEP_MS;
export const sessionCarryExpireAt = (row: { readonly created_at: string }): number => expireAtSeconds(sessionCarryDeadlineMs(row) + ROW_GRACE_MS);
// 宛先にできる PC の数の上限。1 人が登録できるマシンの数の設定（local.max_machines_per_user）の上限と同じ
export const SESSION_CARRY_RECIPIENTS_MAX = 100;

const bytes = z.int().min(1);

// 停止した元の PC の行の下に、セッションごとに 1 行（MACHINE#<マシン> / CARRY#<セッションの ID>）。もう一度停止したら上書きする
export const sessionCarryRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  // コピーを作ったときの、セッションのコンテナの行の世代。前の停止のコピーと見分ける
  generation: z.int().min(1),
  // 暗号文の大きさ（バイト）。最初の分を先に置くので、後の分は置き終えるまで null
  first_bytes: bytes,
  rest_bytes: bytes.nullable(),
  // 引き継がないものの数（置き終えた分の和）。名前と理由は暗号文の中の一覧だけが持つ
  omitted: z.int().min(0),
  // コピーを開ける、持ち主のほかの PC
  recipients: z.array(idOf("mch")).min(1).max(SESSION_CARRY_RECIPIENTS_MAX),
  created_at: utcDateTime,
  // 期限の過ぎた行を、定期ジョブがスパースインデックス purge-pending（ソートキーの頭は CARRY#）で引く
  purge_pending: z.literal(PURGE_PENDING),
  expire_at: expireAt,
});
export type SessionCarryRow = z.infer<typeof sessionCarryRow>;
export const sessionCarryKey = (row: Pick<SessionCarryRow, "machine_id" | "session_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `CARRY#${row.session_id}` });
export const sessionCarryCodec = rowCodec({ latest: { version: 1, schema: sessionCarryRow }, writeVersion: 1, keyOf: sessionCarryKey });
