import { z } from "zod";
import { repairIdentity, rowCodec } from "../row-codec.ts";
import { idOf } from "../ids.ts";
import { githubIssueRef, utcDateTime } from "../values.ts";
import { overwriteRow, type RowKey, sha256Hex, uuid, versionlessRow } from "./common.ts";
import { STOP_TEXT_MAX } from "./sprints.ts";

// db-decisions の行（承認の依頼・答え・承認資料）。規則は docs/nd-factory/detail/decisions.md にある

export const decisionState = z.enum(["waiting", "answered", "canceled"]);
export const deliveryState = z.enum(["pending", "delivering", "delivered", "failed"]);
// 答えを NDF へ渡せなかった理由。NDF の口が足りない・待っている承認が読んだものと違う・起動できなかった
export const deliveryReason = z.enum(["answer_unavailable", "approval_changed", "launch_failed"]);

// 承認の依頼の区分。設計の承認・本番へのマージの承認・NDF の知らない工程の承認・起票の依頼
// （docs/nd-factory/detail/decisions.md の「区分が、だれが答えられるかを決める」）
export const approvalGate = z.enum(["design", "merge", "other", "issue_request"]);
export type ApprovalGate = z.infer<typeof approvalGate>;
// 答えの語。drop はこの課題を外す（NDF へは送らない）、rejected は起票の依頼だけが使う
export const approvalWord = z.enum(["approved", "request_changes", "drop", "rejected"]);
// 答えの理由の上限
export const ANSWER_REASON_MAX = 2_000;

// 承認資料の本文（docs/nd-factory/detail/decisions.md の「承認資料」）。NDF の approval の項目のうち、読む人へ見せるもの。
// 無い項目は null、知らない項目は名前だけを unknown_fields に、上限で切った項目は名前を truncated に持つ
export const MATERIAL_SUMMARY_MAX = 20_000;
export const MATERIAL_DIFF_MAX = 1_048_576;
const fieldNames = z.array(z.string().min(1).max(100)).max(50);
const materialLine = z.string().max(2_000);
export const designFinding = z.strictObject({
  severity: z.string().max(32),
  aspect: z.string().max(64),
  path: z.string().max(500),
  line: z.int().min(0).nullable(),
  body: z.string().max(4_000),
});
export const approvalMaterial = z.strictObject({
  // 設計の要約（Markdown）
  summary: z.string().max(MATERIAL_SUMMARY_MAX).nullable(),
  // 設計のレビューの結果。省いた設計は skipped に理由を持つ
  design_review: z
    .strictObject({ skipped: materialLine.nullable(), rounds: z.int().min(0).nullable(), findings: z.array(designFinding).max(50) })
    .nullable(),
  // 設計の文書の差分（文字として見せる）
  diff: z.string().max(MATERIAL_DIFF_MAX).nullable(),
  // 本番へのマージの材料。NDF が「何が無いか」を書いた欄も、そのまま持つ
  merge: z
    .strictObject({
      pulls: z.array(materialLine).max(100),
      head: z.string().max(64).nullable(),
      into: materialLine.nullable(),
      deploys_checked: z.array(materialLine).max(100),
      risks: z.array(materialLine).max(200),
      reask: materialLine.nullable(),
    })
    .nullable(),
  unknown_fields: fieldNames,
  truncated: fieldNames,
});
export type ApprovalMaterial = z.infer<typeof approvalMaterial>;

// 承認の依頼（PROJECT#<プロジェクト> / APPROVAL#<依頼>）。上書き。
// project_id は表と鍵の決まりで持ち、waiting の索引の区切りの鍵にもなる。答えるか取り消すと waiting_since を消す
export const approvalRow = overwriteRow(1, {
  approval_id: idOf("apr"),
  project_id: idOf("prj"),
  sprint_id: idOf("spr"),
  lane_id: idOf("lane"),
  issue: githubIssueRef,
  gate: approvalGate,
  // 何を承認するか（NDF の文）
  title: z.string().min(1).max(200),
  // 課題の Pull Request の番号。まだ無ければ無い
  pr: z.int().min(1).optional(),
  material_digest: sha256Hex,
  state: decisionState,
  // 答えの ID は答えの要素の冪等の鍵（UUID）
  answer_id: uuid.optional(),
  delivery: deliveryState.optional(),
  // 渡せなかった理由と、NDF の理由の文。依頼は待ちに戻り、次の答えで消える
  delivery_reason: deliveryReason.optional(),
  delivery_text: z.string().max(STOP_TEXT_MAX).optional(),
  waiting_since: utcDateTime.optional(),
});
export type ApprovalRow = z.infer<typeof approvalRow>;
export const approvalKey = (row: Pick<ApprovalRow, "project_id" | "approval_id">): RowKey => ({ pk: `PROJECT#${row.project_id}`, sk: `APPROVAL#${row.approval_id}` });

// 依頼の ID からプロジェクトを引く行（APPROVAL#<依頼> / REF）。依頼の ID だけを受ける操作の認可が、強い整合で読む
export const approvalRefRow = versionlessRow(1, { approval_id: idOf("apr"), project_id: idOf("prj") });
export type ApprovalRefRow = z.infer<typeof approvalRefRow>;
export const approvalRefKey = (row: Pick<ApprovalRefRow, "approval_id">): RowKey => ({ pk: `APPROVAL#${row.approval_id}`, sk: "REF" });

// 承認資料の切れ端（APPROVAL#<依頼> / MATERIAL#<番号>）。資料の JSON を gzip で縮め、1 行の上限（400 KB）に収まるように切る
export const MATERIAL_PART_BYTES = 350_000;
export const materialPartRow = versionlessRow(1, { approval_id: idOf("apr"), part: z.int().min(0).max(99), body: z.instanceof(Uint8Array) });
export type MaterialPartRow = z.infer<typeof materialPartRow>;
export const materialPartKey = (row: Pick<MaterialPartRow, "approval_id" | "part">): RowKey => ({ pk: `APPROVAL#${row.approval_id}`, sk: `MATERIAL#${String(row.part).padStart(2, "0")}` });

// 答えた主体。委任なら委任の ID も持つ
export const answeredBy = z.strictObject({
  kind: z.enum(["human", "delegation"]),
  user_id: idOf("usr"),
  delegation_id: idOf("dlg").optional(),
});

// 答え（PROJECT#<プロジェクト> / APPROVAL#<依頼>#ANSWER#<答え>）。上書き。
// 確定した列を書き換えず、claimed_generation と ndf_event_seqs だけを空のときに 1 回書き足す（I5）。書き足しを読んだ version で照らすため、
// docs/nd-factory/detail/core.md の行の書き手の決定 2 で version を持つ
export const answerRow = overwriteRow(1, {
  answer_id: uuid,
  project_id: idOf("prj"),
  // 依頼の ID
  parent_id: idOf("apr"),
  word: approvalWord,
  reason: z.string().max(ANSWER_REASON_MAX).optional(),
  material_digest: sha256Hex.optional(),
  head_sha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  answered_by: answeredBy,
  answered_at: utcDateTime,
  claimed_generation: z.int().min(0).optional(),
  ndf_event_seqs: z.array(z.int().min(0)).optional(),
});
export type AnswerRow = z.infer<typeof answerRow>;
export const answerKey = (row: Pick<AnswerRow, "project_id" | "parent_id" | "answer_id">): RowKey => ({
  pk: `PROJECT#${row.project_id}`,
  sk: `APPROVAL#${row.parent_id}#ANSWER#${row.answer_id}`,
});

// 行の版の読み手と書き手。今の行はどれも版 1 で、前の版を持たない。
// U3b より前の書き手が保存した行（incarnation と、U3b で足した version の無い行）を、旧形式の補い（repairIdentity）で読む
export const approvalCodec = rowCodec({ latest: { version: 1, schema: approvalRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: approvalKey });
export const approvalRefCodec = rowCodec({ latest: { version: 1, schema: approvalRefRow }, writeVersion: 1, keyOf: approvalRefKey });
export const materialPartCodec = rowCodec({ latest: { version: 1, schema: materialPartRow }, writeVersion: 1, keyOf: materialPartKey });
export const answerCodec = rowCodec({ latest: { version: 1, schema: answerRow }, writeVersion: 1, repair: repairIdentity({ version: true }), keyOf: answerKey });
