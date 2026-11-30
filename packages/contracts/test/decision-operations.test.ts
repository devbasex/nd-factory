import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { type NdfAnswerWord, ndfAnswerWord } from "../src/ndf.ts";
import type { OperationDef } from "../src/operation.ts";
import { operationByName } from "../src/operations/index.ts";

// 承認の依頼と問いの 4 つの操作の形（#28 の受け入れ条件 12〜15）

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

  it("答えの語のすべてに、読み直しの書いた後の見本がある", () => {
    const after = op("approvals.get").examples!.after!;
    for (const word of ndfAnswerWord.options as readonly NdfAnswerWord[]) expect(Object.keys(after)).toContain(`approvals.answer.${word}`);
  });
});

describe("questions.answer のアイテム", () => {
  const base = { question_id: `qst_${UUID}`, version: 1, idempotency_key: UUID };
  const accepts = (value: Record<string, unknown>) => itemOf("questions.answer").safeParse({ ...base, ...value }).success;

  it("選択肢のある問いは選択肢が必須で、無い問いは文が必須", () => {
    expect(accepts({ mode: "choice", choice_id: "split" })).toBe(true);
    expect(accepts({ mode: "choice" })).toBe(false);
    expect(accepts({ mode: "text", text: "作り物の答え" })).toBe(true);
    expect(accepts({ mode: "text", text: "" })).toBe(false);
  });
});

describe("見本", () => {
  it("approvals.get の normal は、承認ゲートの依頼を先頭に、起票の依頼を持つ", () => {
    const [first, ...rest] = normalOf("approvals.get");
    expect(first).toMatchObject({ gate: "design", state: "waiting" });
    expect(rest.some((item) => item["gate"] === "issue_request" && item["issue_request"] !== null && item["routes"] instanceof Array)).toBe(true);
  });

  it("questions.get の normal は、推しの案と選択肢を持つ問いを先頭に、選択肢の無い問いを持つ", () => {
    const [first, ...rest] = normalOf("questions.get");
    expect((first!["options"] as unknown[]).length).toBeGreaterThan(1);
    expect(first!["recommended"]).not.toBeNull();
    expect(rest.some((item) => (item["options"] as unknown[]).length === 0)).toBe(true);
  });
});
