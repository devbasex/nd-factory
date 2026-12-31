import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey } from "../common.ts";
import { secretKind, secretName, secretToolId } from "../secrets.ts";

// 接続の確認の依頼の行（#2186。docs/nd-factory/mission-scenario-checks.md の「接続の確認」）

// 結果の種類。値も、相手の応答も、理由の文も持たない。
// connected 接続できた・wrong_value 値が違う・expired 期限切れか取り消し・forbidden 権限不足・login_required ログインが必要・
// unreachable 届かない・busy 混んでいる・unverified 未確認（確認の操作か CLI が無い・分類できない）
export const secretCheckResult = z.enum(["connected", "wrong_value", "expired", "forbidden", "login_required", "unreachable", "busy", "unverified"]);
export type SecretCheckResult = z.infer<typeof secretCheckResult>;

// 依頼の進み。requested 本人が依頼した（値を置けたセッションを待つ） → handed マシンへ渡した → done 結果を受けた
export const secretCheckState = z.enum(["requested", "handed", "done"]);
// 依頼と結果を残す長さ（秒）
export const SECRET_CHECK_TTL_SECONDS = 86_400;
// マシンへ渡してから、結果を受ける長さ（秒）。確認は 10 秒で打ち切るので、過ぎたら届かないものとする
export const SECRET_CHECK_REPLY_SECONDS = 120;

// セッション 1 つの指し方
export const sessionRef = z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses") });

// 接続の確認の依頼 1 回（USER#<利用者> / SECRET_CHECK#<依頼の ID>）。上書き。値の欄は形の上で持たない
export const secretCheckRow = overwriteRow(1, {
  user_id: idOf("usr"),
  check_id: idOf("sck"),
  // 値を使うプロジェクト。確認は、このプロジェクトのセッションのコンテナで打つ
  project_id: idOf("prj"),
  secret_id: idOf("sec"),
  // 会話への文に書く、依頼したときの名前・種類・ツール。結果が届く前にシークレットを消しても書ける
  name: secretName,
  kind: secretKind,
  tool: secretToolId,
  // 結果を知らせる会話のセッション。指さなければ知らせない
  notify: sessionRef.optional(),
  state: secretCheckState,
  // 渡したマシンと、確認を打つセッション。渡すまでは無い
  handed: z.strictObject({ ...sessionRef.shape, at: utcDateTime }).optional(),
  // 結果を受けるまでは無い
  result: secretCheckResult.optional(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type SecretCheckRow = z.infer<typeof secretCheckRow>;
export const secretCheckKey = (row: Pick<SecretCheckRow, "user_id" | "check_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `SECRET_CHECK#${row.check_id}` });
export const secretCheckCodec = rowCodec({ latest: { version: 1, schema: secretCheckRow }, writeVersion: 1, keyOf: secretCheckKey });
