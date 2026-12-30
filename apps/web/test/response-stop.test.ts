import { describe, expect, it } from "vitest";
import type { LocalInput } from "../src/screens/local/question-answer.tsx";
import { handedStopOf, responseStopOf } from "../src/screens/local/response-stop.ts";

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

describe("渡し始めた後の文の止め方（#2375）", () => {
  const at = (ms: number) => new Date(NOW + ms).toISOString();
  const sent = (state: LocalInput["state"]): LocalInput => ({ ...message, state });
  const stopFor = (state: LocalInput["state"]): LocalInput => ({ ...stop(state), message_id: message.input_id });
  const landed = new Map([[message.input_id, at(1_000)]]);
  const kindOf = (inputs: readonly LocalInput[], seen: ReadonlyMap<string, string | null>, state: Parameters<typeof handedStopOf>[2], now = NOW + 2_000) => handedStopOf(inputs, seen, state, now)?.kind ?? null;
  const waiting = (ms: number) => ({ kind: "waiting" as const, at: at(ms) });
  const working = (ms: number) => ({ kind: "working" as const, at: at(60_000), since: at(ms) });

  it("PC が受け取り、会話にまだ見えない文は、会話が何をしていても取り消す", () => {
    for (const state of [waiting(0), working(-60_000), { kind: "asking" as const, at: at(0) }, null]) expect(kindOf([sent("claimed")], new Map(), state)).toBe("cancel");
    expect(kindOf([sent("pending")], new Map(), waiting(0))).toBeNull();
    expect(kindOf([{ ...sent("claimed"), origin: "secrets_given" }], new Map(), waiting(0))).toBeNull();
    expect(kindOf([{ ...sent("claimed"), origin: "ask_conversation", answers: ["見本（知らせだけで、返事は要りません）。"] }], new Map(), waiting(0))).toBeNull();
  });

  it("会話に載った文は、応答が始まったと届くまでの間も、その文の応答として止める", () => {
    for (const state of ["claimed", "delivered"] as const) expect(kindOf([sent(state)], landed, waiting(0))).toBe("stop");
    expect(kindOf([sent("delivered")], new Map(), waiting(0))).toBe("stop");
    expect(kindOf([sent("delivered")], landed, working(1_500))).toBe("stop");
    // 応答の途中に読んだ文も、その応答を止める
    expect(kindOf([sent("delivered")], landed, working(-60_000), NOW + 600_000)).toBe("stop");
  });

  it("応答が終わったか、文より後に別の応答が始まったか、もう止めたら、その文では止めない", () => {
    expect(kindOf([sent("delivered")], landed, waiting(20_000), NOW + 20_000)).toBeNull();
    expect(kindOf([sent("delivered")], landed, waiting(0), NOW + 60_000)).toBeNull();
    expect(kindOf([sent("delivered")], landed, working(60_000), NOW + 61_000)).toBeNull();
    for (const state of ["delivered", "failed"] as const) expect(kindOf([sent("delivered"), stopFor(state)], landed, waiting(0))).toBeNull();
    expect(kindOf([sent("withdrawn"), stopFor("delivered")], landed, waiting(0))).toBeNull();
  });

  it("結果は、文だけを取り消したか、応答がもう終わっていて取り消せなかったかを分けて出す", () => {
    expect(responseStopOf([sent("withdrawn"), stopFor("delivered")], NOW)).toBe("local.message.withdrawn");
    expect(responseStopOf([sent("delivered"), stopFor("delivered")], NOW)).toBe("local.message.responseStopped");
    expect(responseStopOf([sent("delivered"), stopFor("failed")], NOW)).toBe("local.message.alreadyAnswered");
  });
});
