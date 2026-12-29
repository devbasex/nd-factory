import { z } from "zod";
import { idOf } from "../../ids.ts";
import { SESSION_CARRY_RECIPIENTS_MAX, signedReceivingKey } from "../../rows/local.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#2248");

export const RECEIVING_KEYS_OPERATIONS = [
  // 受け取りキーの公開鍵を登録し、同じ持ち主のほかの所有PC の公開鍵を読む
  self("machine", "machine.receiving_keys.create", "write", PERIODIC),
  self("machine", "machine.receiving_keys.list", "write"),
] as const;

// ---- 受け取りキー（#2248。docs/nd-factory/detail/machine-security.md の「受け取りキー」） ----

// 端末キーで署名した公開鍵。署名が合わなければ 400 body_invalid。どちらの経路も、フィーチャートグル session_move が Off の間は 404 feature_disabled
export const receivingKeysCreateRequest = z.strictObject({ signed_key: signedReceivingKey });
export const receivingKeysCreateResponse = z.strictObject({ result: z.literal("recorded"), request_interval_seconds: requestIntervalSeconds });
export const receivingKeysListRequest = z.strictObject({});
// 同じ持ち主のほかの所有PC の分だけ。fingerprint は登録した端末キーのもので、nd ランタイムは signed_key の署名をこれと照らしてから使う
export const receivingKeysListResponse = z.strictObject({
  keys: z.array(z.strictObject({ machine_id: idOf("mch"), fingerprint: z.string().min(1).max(128), signed_key: signedReceivingKey })).max(SESSION_CARRY_RECIPIENTS_MAX),
  request_interval_seconds: requestIntervalSeconds,
});
export type ReceivingKeysListResponse = z.infer<typeof receivingKeysListResponse>;
