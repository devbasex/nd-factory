import { describe, expect, it } from "vitest";
import type { LocalInput } from "../src/screens/local/question-answer.tsx";
import { responseStopOf } from "../src/screens/local/response-stop.ts";

// 応答の停止の今の様子（docs/nd-factory/detail/local-conversation.md の「送信の取り下げと応答の停止」）

const AT = "2026-01-02T00:00:00.000Z";
const NOW = Date.parse(AT);
const stop = (state: LocalInput["state"]): LocalInput => ({ input_id: "inp_01935b4e-7c2a-7d10-8f3e-000000000001", question_id: null, answers: [], interrupt: true, state, created_at: AT });
const message: LocalInput = { input_id: "inp_01935b4e-7c2a-7d10-8f3e-000000000002", question_id: null, answers: ["続けて"], state: "pending", created_at: AT };

describe("応答の停止の様子", () => {
  it("結果が来るまでは止めている途中で、来たら結果ごとに分ける", () => {
    expect(responseStopOf([stop("pending")], NOW + 600_000)).toBe("stopping");
    expect(responseStopOf([stop("delivered")], NOW)).toBe("local.message.responseStopped");
    expect(responseStopOf([stop("failed")], NOW)).toBe("local.message.responseEnded");
    expect(responseStopOf([stop("withdrawn")], NOW + 91_000)).toBe("local.message.notStopped");
  });

  it("結果は、2 分たつか、次の文を送ると消える", () => {
    expect(responseStopOf([stop("delivered")], NOW + 120_000)).toBeNull();
    expect(responseStopOf([stop("delivered"), message], NOW)).toBeNull();
    expect(responseStopOf([], NOW)).toBeNull();
  });
});
