import type { ApprovalAnswerResult, ApprovalRequest } from "@nd-factory/contracts/machine-endpoint";
import { approvalCodec, type ApprovalGate, approvalRefCodec, type ApprovalRow, materialPartCodec } from "@nd-factory/contracts/rows/decisions";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import { redact } from "@nd-factory/core/redact";
import { cleanMaterial, fitted, materialParts } from "./material.ts";
import { cleanText } from "./urls.ts";

// 承認の依頼の行の組み立て

// 区分は止まった工程の名前で決める。本文を読んで推し量らない
const GATES: Readonly<Record<string, ApprovalGate>> = { approve_design: "design", approve_merge: "merge", release: "release", release_pull: "release_pull", ask: "ask", ask_verification: "verify" };
const TITLE_MAX = 200;

/** 止まった工程の名前の区分 */
export const gateOf = (step: string): ApprovalGate => GATES[step] ?? "other";

/**
 * 依頼・引き当て・資料の行を作る書き込み。answer_id があれば、答えを持って作る（同じ問いへの前の答えを送り直す依頼。待ちに載せず、送達を待つ）。
 * 答えの行は呼び手が足す
 */
export function approvalItems(
  about: Pick<ApprovalRow, "approval_id" | "project_id" | "origin" | "tracker" | "issue" | "pr" | "notice_pending" | "issuer" | "triage" | "triage_until" | "triage_reason" | "repeated" | "answer_id">,
  request: Pick<ApprovalRequest, "step" | "what" | "digest" | "material">,
  now: string,
): TransactItem[] {
  const { approval_id, project_id } = about;
  const state = about.answer_id === undefined ? ({ state: "waiting", waiting_since: now } as const) : ({ state: "answered", delivery: "pending" } as const);
  const create = (item: NonNullable<TransactItem["item"]>): TransactItem => putIfAbsent({ table: "decisions", item, onConflict: "fail" });
  return [
    create(
      rowToCreate(approvalCodec, {
        ...about,
        version: 1,
        gate: gateOf(request.step),
        title: fitted(redact(request.what) as string, TITLE_MAX, cleanText).text,
        ...(request.material.verify === undefined ? {} : { estimate: fitted(redact(request.material.verify.cost) as string, TITLE_MAX, cleanText).text }),
        material_digest: request.digest,
        ...state,
      }),
    ),
    create(rowToCreate(approvalRefCodec, { approval_id, project_id })),
    ...materialParts(approval_id, cleanMaterial(request.material)).map((part) => create(rowToCreate(materialPartCodec, part))),
  ];
}

/** 答えを渡せなかった依頼を、理由と一緒に待ちへ戻した行。答えた人はフロントを離れていることが多いので、印を付け直し、人が答えられるならハートビートがもう 1 回知らせる */
export function returnedRow(approval: ApprovalRow, result: Pick<ApprovalAnswerResult, "reason" | "text">, now: string): ApprovalRow {
  const { answer_id: _answer, delivery_text: _text, ...row } = approval;
  return { ...row, state: "waiting", waiting_since: now, notice_pending: true, delivery: "failed", delivery_reason: result.reason, ...(result.text === null ? {} : { delivery_text: redact(result.text) as string }) };
}
