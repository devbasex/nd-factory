import type { ApprovalAnswerResult, ApprovalRequest } from "@nd-factory/contracts/machine-endpoint";
import { approvalCodec, approvalRefCodec, type ApprovalRow, gateOf, materialPartCodec } from "@nd-factory/contracts/rows/decisions";
import { type MarkChange, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import { redact } from "@nd-factory/core/redact";
import { cleanMaterial, fitted, materialParts } from "./material.ts";

// 承認の依頼の行の組み立て

const TITLE_MAX = 200;

/** 依頼の行に置く 1 文の要約の欄。掃除した（伏せ字を通した）資料の値を渡す。無いか空白だけなら、欄を持たない */
export function headlineColumn(headline: string | undefined): Pick<ApprovalRow, "headline"> {
  const text = headline?.trim() ?? "";
  return text === "" ? {} : { headline: fitted(text, TITLE_MAX).text };
}

/**
 * 依頼・引き当て・資料の行を作る書き込み。answer_id があれば、答えを持って作る（同じ問いへの前の答えを送り直す依頼。待ちに載せず、送達を待つ）。
 * 答えの行は呼び手が足す。marks は、依頼の行と一緒に進める変化の印
 */
export function approvalItems(
  about: Pick<ApprovalRow, "approval_id" | "project_id" | "origin" | "tracker" | "issue" | "pr" | "notice_pending" | "issuer" | "triage" | "triage_until" | "triage_reason" | "repeated" | "owner_only" | "answer_id">,
  request: Pick<ApprovalRequest, "step" | "what" | "digest" | "material">,
  now: string,
  marks: readonly MarkChange[] = [],
): TransactItem[] {
  const { approval_id, project_id } = about;
  const material = cleanMaterial(request.material);
  const state = about.answer_id === undefined ? ({ state: "waiting", waiting_since: now } as const) : ({ state: "answered", delivery: "pending" } as const);
  const create = (item: NonNullable<TransactItem["item"]>): TransactItem => putIfAbsent({ table: "decisions", item, onConflict: "fail" });
  const approval = create(
    rowToCreate(approvalCodec, {
      ...about,
      version: 1,
      gate: gateOf(request.step),
      title: fitted(redact(request.what) as string, TITLE_MAX).text,
      ...headlineColumn(material.brief?.headline),
      ...(request.material.verify === undefined ? {} : { estimate: fitted(redact(request.material.verify.cost) as string, TITLE_MAX).text }),
      ...((material.merge?.reask ?? "") === "" ? {} : { reasked: true as const }),
      ...(material.verify?.acceptance_test_id === undefined ? {} : { acceptance_test_id: material.verify.acceptance_test_id }),
      ...(about.pr === undefined ? {} : { asked_head: material.merge?.head ?? null }),
      material_digest: request.digest,
      ...state,
    }),
  );
  return [
    { ...approval, marks },
    create(rowToCreate(approvalRefCodec, { approval_id, project_id })),
    ...materialParts(approval_id, material).map((part) => create(rowToCreate(materialPartCodec, part))),
  ];
}

/** 答えを渡せなかった依頼を、理由と一緒に待ちへ戻した行。答えた人はフロントを離れていることが多いので、印を付け直し、人が答えられるならハートビートがもう 1 回知らせる */
export function returnedRow(approval: ApprovalRow, result: Pick<ApprovalAnswerResult, "reason" | "text">, now: string): ApprovalRow {
  const { answer_id: _answer, delivery_text: _text, ...row } = approval;
  return { ...row, state: "waiting", waiting_since: now, notice_pending: true, delivery: "failed", delivery_reason: result.reason, ...(result.text === null ? {} : { delivery_text: redact(result.text) as string }) };
}
