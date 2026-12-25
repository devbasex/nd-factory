import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { OperationDef } from "../src/operation.ts";
import { operationByName, OPERATIONS } from "../src/operations/index.ts";
import { type ApprovalMaterial, approvalWord } from "../src/rows/decisions.ts";

// 承認の依頼の操作の形

const UUID = "01935b4e-7c2a-7d10-8f3e-00000000d002";
const DIGEST = "3f9a1c7e".repeat(8);

const op = (name: string): OperationDef => operationByName(name)!;
const itemOf = (name: string) => op(name).item as z.ZodType;
const normalOf = (name: string) => (op(name).examples!.normal as { ok: true; item: Record<string, unknown> }[]).map((r) => r.item);

describe("approvals.answer のアイテム", () => {
  const base = { approval_id: `apr_${UUID}`, version: 1, material_digest: DIGEST, idempotency_key: UUID };
  const accepts = (value: Record<string, unknown>) => itemOf("approvals.answer").safeParse({ ...base, ...value }).success;

  it("承認は理由なしで受け、差し戻しは理由が空でないときだけ受ける", () => {
    expect(accepts({ answer: "approved" })).toBe(true);
    expect(accepts({ answer: "approved", reason: "作り物" })).toBe(false);
    expect(accepts({ answer: "request_changes" })).toBe(false);
    expect(accepts({ answer: "request_changes", reason: "" })).toBe(false);
    expect(accepts({ answer: "request_changes", reason: "作り物" })).toBe(true);
    expect(accepts({ answer: "rejected" })).toBe(true);
  });

  it("要約値の無いアイテムは受けない", () => {
    const { material_digest: _drop, ...rest } = base;
    expect(itemOf("approvals.answer").safeParse({ ...rest, answer: "approved" }).success).toBe(false);
  });

  it("送れる答えの語のすべてに、読み直しの書いた後の見本がある。前の答え drop（課題を外す）は送れない", () => {
    const after = op("approvals.get").examples!.after!;
    expect(itemOf("approvals.answer").safeParse({ ...base, answer: "drop", note: "作り物" }).success).toBe(false);
    for (const word of approvalWord.exclude(["drop"]).options) expect(Object.keys(after)).toContain(`approvals.answer.${word}`);
  });
});

describe("消した問いの操作", () => {
  it("questions.* の操作と、別の課題を外す drop_issues は無い", () => {
    expect(OPERATIONS.filter((o) => o.name.startsWith("questions."))).toEqual([]);
    const base = { approval_id: `apr_${UUID}`, version: 1, material_digest: DIGEST, idempotency_key: UUID };
    expect(itemOf("approvals.answer").safeParse({ ...base, answer: "approved", drop_issues: [13] }).success).toBe(false);
  });
});

describe("見本", () => {
  it("approvals.get の normal は、設計の承認を先頭に、起票の依頼・本番へのマージの承認・リリースの確認・ndf ask の質問・リリースの PR のマージの承認・検証依頼・要求の承認の初回と取り直し・オーガナイザーが人へ出した質問を持つ", () => {
    const [first, ...rest] = normalOf("approvals.get");
    expect(first).toMatchObject({ gate: "design", state: "waiting", relay: null });
    expect(rest.map((item) => item["gate"])).toEqual(["issue_request", "merge", "release", "ask", "release_pull", "verify", "requirement", "requirement", "ask"]);
    expect(rest.at(-1)).toMatchObject({ triage_reason: "escalated", relay: { language: "ja", free_text: true } });
  });

  it("要求の承認の見本は、受け入れ条件と「決めること」の推す案と理由を持ち、取り直しだけが前に承認した受け入れ条件を持つ（#1960）", () => {
    const [first, again] = normalOf("approvals.get").filter((item) => item["gate"] === "requirement").map((item) => item["material"] as ApprovalMaterial);
    expect(first).toMatchObject({ purpose: expect.any(String), acceptance_criteria: expect.any(Array), unchanged: expect.any(Array), decisions: [{ recommendation: expect.any(String), reason: expect.any(String) }] });
    expect(first).not.toHaveProperty("approved_criteria");
    expect(again?.approved_criteria).not.toEqual(again?.acceptance_criteria);
    // 一覧にも同じ 2 件が並ぶ
    const listed = (op("approvals.list").examples!.normal as { items: Record<string, unknown>[] }[]).flatMap((page) => page.items);
    expect(listed.filter((row) => row["gate"] === "requirement")).toHaveLength(2);
  });
});
