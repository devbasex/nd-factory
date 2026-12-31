import { z } from "zod";
import { idOf } from "../../ids.ts";
import { refusedRefusal } from "../../refusal.ts";
import { authPublicKey, sealedSecrets } from "../../rows/local.ts";

// 2 つ以上の領域が使う形だけを置く。領域のファイルは読まない

// 要求の再送の間隔（秒）。フロントを見ている間は 2、見ていなければ 60（設計書の決定 11）
export const requestIntervalSeconds = z.union([z.literal(2), z.literal(60)]);

// 束で送った要求の、1 件ごとの結果。並びは送った順。closed は、今の状態と合わないか、もう終わっている件。
// 断った形（形の誤った件）は、使える機能 refusal_result を知らせる版にだけ返し、知らせない版には closed で返す（#3829）
export const batchItemResult = z.union([z.enum(["recorded", "closed"]), refusedRefusal]);
export type BatchItemResult = z.infer<typeof batchItemResult>;

export const containerIdent = { session_id: idOf("ses"), generation: z.int().min(1) };

// nd ランタイム用の接続チケットの形（エディターと手元の Chrome の中継）
export const EDITOR_TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

// 始める途中のセッション 1 つに渡すシークレットの受け取り。public_key は、受け取り 1 回だけのキーペアの公開鍵（docs/nd-factory/detail/secrets.md の「コンテナへの展開」）
export const sealedRequest = { ...containerIdent, public_key: authPublicKey };
// 渡せなければ null。理由も名前も返さない。revision は包んだ組の版（セッションの行の secrets_revision。後から足していなければ 0）で、
// 動いているセッションへ置けたら、nd ランタイムがこの版を知らせる。この項目を知らない前の API は載せない
export const sealedResponse = { sealed: sealedSecrets.nullable(), request_interval_seconds: requestIntervalSeconds };
