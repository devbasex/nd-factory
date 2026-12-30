import { describe, expect, it } from "vitest";
import { INPUT_ANSWER_MAX } from "../src/rows/local.ts";
import { MALFORMED_ASKS_MAX } from "../src/rows/local/malformed-asks.ts";
import { malformedAsksText } from "../src/triage.ts";

// 形に合わない質問を、オーガナイザーの会話へ知らせる文（#3490）

describe("malformedAsksText", () => {
  it("会話への文 1 つに収まる分だけを書き、書いた件数を返す", () => {
    const ask = { question_id: "0123456789abcdef0123456789abcdef", kind: "ask" as const, fields: Array.from({ length: 10 }, () => "recommendation.reason") };
    const { text, told } = malformedAsksText(Array.from({ length: MALFORMED_ASKS_MAX }, () => ask));
    expect(text.length).toBeLessThanOrEqual(INPUT_ANSWER_MAX);
    expect(told).toBeGreaterThan(0);
    expect(told).toBeLessThan(MALFORMED_ASKS_MAX);
    expect(text.split(ask.question_id)).toHaveLength(told + 1);
  });
});
