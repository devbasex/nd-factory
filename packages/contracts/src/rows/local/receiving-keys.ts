import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { overwriteRow, type RowKey } from "../common.ts";

// 受け取りキーの公開鍵の行（docs/nd-factory/detail/machine-security.md の「受け取りキー」）。秘密鍵は PC から出さない。
// マシンの行は要求のたびに書き直すので、約 3 KB ある署名した公開鍵は別の行に置く。読み書きは apps/api/src/modules/machines/receiving-keys.ts

// age の公開鍵（ML-KEM-768 と X25519 を合わせた形。1,216 バイトの bech32）。age は、ほかの形の公開鍵と混ぜて暗号化できないので、この形だけを受ける
export const receivingPublicKey = z.string().regex(/^age1pq1[ac-hj-np-z02-9]{1952}$/);
// マシンの ID と公開鍵を端末キーで署名した JWS。中身の確かめは packages/core/src/auth/receiving-key.ts
export const signedReceivingKey = z.string().min(1).max(4_096);

// マシンごとに 1 行（MACHINE#<マシン> / RECEIVING_KEY）。登録し直したら上書きする
export const receivingKeyRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  signed_key: signedReceivingKey,
  updated_at: utcDateTime,
});
export type ReceivingKeyRow = z.infer<typeof receivingKeyRow>;
export const receivingKeyKey = (row: Pick<ReceivingKeyRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "RECEIVING_KEY" });
export const receivingKeyCodec = rowCodec({ latest: { version: 1, schema: receivingKeyRow }, writeVersion: 1, keyOf: receivingKeyKey });
