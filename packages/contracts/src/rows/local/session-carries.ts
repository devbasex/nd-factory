import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey } from "../common.ts";

// 再開用のコピーの行（docs/nd-factory/session-move.md の「サービスの側」）。中身の形は session-carry.ts で、暗号文の中にだけある。
// ファイルの名前と中身・送り先と受け取り先の URL は持たない。まだどの処理も使わない（#2255・#2257 が使う）

// コピーを置いておく長さ。過ぎたら受け取り先を渡さない
export const SESSION_CARRY_KEEP_MS = 72 * 60 * 60 * 1000;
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
  // 引き継がないものの数。名前と理由は暗号文の中の一覧だけが持つ
  omitted: z.int().min(0),
  // コピーを開ける、持ち主のほかの PC
  recipients: z.array(idOf("mch")).min(1).max(SESSION_CARRY_RECIPIENTS_MAX),
  created_at: utcDateTime,
  expire_at: expireAt,
});
export type SessionCarryRow = z.infer<typeof sessionCarryRow>;
export const sessionCarryKey = (row: Pick<SessionCarryRow, "machine_id" | "session_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `CARRY#${row.session_id}` });
export const sessionCarryCodec = rowCodec({ latest: { version: 1, schema: sessionCarryRow }, writeVersion: 1, keyOf: sessionCarryKey });
