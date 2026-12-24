import { describe, expect, it } from "vitest";
import { localQuestionDigest, localQuestionsOf, questionOpenedAt } from "../src/local-question.ts";

// 問いの読み方（#624）。説明と見本を読んでも、問いの要約値は足す前と同じ値のままにする

const INPUT = {
  questions: [
    { question: "どちらにしますか", header: "案", multiSelect: false, options: [{ label: "案 A", description: "速い" }, { label: "案 B" }] },
    { question: "対象は", multiSelect: true, options: [{ label: "API" }] },
  ],
};

describe("手元の問いの読み方", () => {
  it("選択肢の説明と見本と見出しを読む。無いか空なら null にする", () => {
    const [first, second] = localQuestionsOf({
      questions: [
        { question: "どちらにしますか", header: "案", multiSelect: false, options: [{ label: "案 A", description: "速い", preview: "```\nA\n```" }, { label: "案 B", description: "" }, { label: 1 }] },
        { question: "対象は", multiSelect: true, options: [{ label: "API", description: 3 }] },
      ],
    });
    expect(first).toEqual({
      question: "どちらにしますか",
      header: "案",
      multiSelect: false,
      options: [
        { label: "案 A", description: "速い", preview: "```\nA\n```" },
        { label: "案 B", description: null, preview: null },
      ],
    });
    expect(second).toEqual({ question: "対象は", header: null, multiSelect: true, options: [{ label: "API", description: null, preview: null }] });
  });

  it("問いの ID から開いた時刻を読み、日時に直せなければ null にする", () => {
    expect(questionOpenedAt(`${"0123456789abcdef".repeat(2)}-1767398280000`)).toBe("2026-01-02T23:58:00.000Z");
    expect(questionOpenedAt(`${"0123456789abcdef".repeat(2)}-9999999999999999`)).toBeNull();
  });

  it("要約値は、説明・見本・見出しを足す前と同じ値になる", () => {
    // 足す前の版（選択肢の名前だけを読む版）が同じ入力に出した値
    expect(localQuestionDigest(localQuestionsOf(INPUT))).toBe("7a6f4e08e5a81407f57b3054482499f4");
    const withMore = { questions: INPUT.questions.map((q) => ({ ...q, header: "別", options: q.options.map((o) => ({ ...o, description: "別の説明", preview: "別の見本" })) })) };
    expect(localQuestionDigest(localQuestionsOf(withMore))).toBe("7a6f4e08e5a81407f57b3054482499f4");
  });
});
