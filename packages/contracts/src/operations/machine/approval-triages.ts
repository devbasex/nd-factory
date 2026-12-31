import { z } from "zod";
import { idOf } from "../../ids.ts";
import { sha256Hex, uuid } from "../../rows/common.ts";
import { ANSWER_REASON_MAX, askMaterial, askOption, relayMaterial, VERIFY_STEPS_MAX } from "../../rows/decisions.ts";
import { failureText } from "../../rows/local.ts";
import { heldRefusal } from "../../refusal.ts";
import { ownedBy } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#8");

export const APPROVAL_TRIAGES_OPERATIONS = [
  // バトラーかオーガナイザーが自分で答えた・人へ出した・取り下げた依頼を、返した者とともに操作の記録に残す
  self("machine", "machine.approval_triages.create", "write", { auditKeys: ["machine_id", "approval_id"] }),
] as const;

// ---- オーガナイザーが先に捌く（#1385） ----
// コンテナの中の `nd-approvals answer|escalate|withdraw` の返し。nd ランタイムが、返しを書いたコンテナと依頼の要約値（`nd-approvals` の digest）を添えて送る。
// サーバーは、そのマシンのそのコンテナの依頼だけを捌かせる（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」）
export const APPROVAL_TRIAGES_MAX = 10;
// request_id は返し 1 件の ID（UUID）。自分で答えた答えの ID になり、応答を失って送り直しても 2 回答えない
const triageText = z.string().min(1).max(ANSWER_REASON_MAX);
const triageShapes = <E extends z.ZodRawShape>(extra: E) => {
  const ident = { ...extra, request_id: uuid, digest: sha256Hex };
  return z.discriminatedUnion("action", [
    // 自分で答える。答えの語と文の決まりは人の答えと同じ
    z.strictObject({
      ...ident,
      action: z.literal("answer"),
      word: z.enum(["approved", "request_changes", "reply", "as_expected", "different", "cannot"]),
      option: askOption.shape.label.optional(),
      text: triageText.optional(),
      step: z.int().min(1).max(VERIFY_STEPS_MAX).optional(),
    }),
    // 人へ出す。取り次ぎの資料を付ける
    z.strictObject({ ...ident, action: z.literal("escalate"), relay: relayMaterial }),
    // 取り下げる。`ndf ask` の質問と検証依頼だけ。受けたら nd ランタイムが NDF で質問を取り下げる
    z.strictObject({ ...ident, action: z.literal("withdraw"), reason: triageText }),
    // キューの失敗を人へ回す（#1507）。digest は、頼む文に書かれた失敗の要約値。reason は人へ回すわけ、todo は人がすること
    z.strictObject({ ...ident, action: z.literal("escalate-failure"), reason: failureText, todo: failureText }),
  ]);
};
// コンテナの中のコマンドが共有の場所へ書く返し。どのコンテナのものかは、書いた場所で nd ランタイムが決める
export const triageReturn = triageShapes({});
export type TriageReturn = z.infer<typeof triageReturn>;
export const approvalTriage = triageShapes({ container_id: idOf("ses") });
export type ApprovalTriage = z.infer<typeof approvalTriage>;
export const approvalTriagesRequest = z.strictObject({ triages: z.array(approvalTriage).min(1).max(APPROVAL_TRIAGES_MAX) });
// 断る理由。not_found はそのコンテナの依頼が無い、state_mismatch はもう待っていない、triage_closed はオーガナイザー待ちでない（期限を過ぎたか人へ出した）、
// human_only はオーガナイザーが答えられない依頼、cannot_withdraw は取り下げられない依頼、item_invalid は答えか取り次ぎの資料の形が区分に合わないか、取り次ぎの資料に項目が抜けている、
// language_mismatch は取り次ぎの資料の言語が利用者の言語と違う
export const TRIAGE_REFUSALS = ["not_found", "state_mismatch", "triage_closed", "human_only", "cannot_withdraw", "item_invalid", "language_mismatch"] as const;
export const triageRefusal = z.enum(TRIAGE_REFUSALS);
export type TriageRefusal = z.infer<typeof triageRefusal>;
// recorded は受けた。取り下げなら、nd ランタイムが NDF で取り下げる質問の ID（question_id）を添える
export const approvalTriageResult = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("recorded"), question_id: askMaterial.shape.question_id.nullable() }),
  z.strictObject({ result: z.literal("refused"), status: z.int().min(400).max(499), reason: triageRefusal }),
  // 依頼を待たせている（リポジトリが未登録など）ので、捌けない。使える機能 approval_refusals を知らせる版にだけ返す（#3493）
  heldRefusal,
]);
export type ApprovalTriageResult = z.infer<typeof approvalTriageResult>;
export const approvalTriagesResponse = z.strictObject({ results: z.array(approvalTriageResult).max(APPROVAL_TRIAGES_MAX), request_interval_seconds: requestIntervalSeconds });
