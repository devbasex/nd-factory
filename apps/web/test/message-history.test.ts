import { describe, expect, it } from "vitest";
import { draftOf, matchDelivered, moveRecall, sentTexts, startRecall } from "../src/screens/local/message-history.ts";
import type { DisplayUnit } from "../src/transcript/types.ts";

// 会話の入力欄の履歴（#771）。並べ方とたどり方

const at = (second: number) => `2026-01-02T00:00:${String(second).padStart(2, "0")}.000Z`;
const human = (text: string, second: number | null, fromScreen = false): DisplayUnit => ({
  kind: "human",
  key: `${text}-${second}`,
  at: second === null ? null : at(second),
  text,
  images: [],
  ...(fromScreen ? { fromScreen: true } : {}),
  source: { lines: [0] },
});
const input = (text: string, second: number, state: "pending" | "delivered" | "failed" = "pending", question_id: string | null = null) => ({ question_id: question_id as never, answers: [text], state, created_at: at(second) });

describe("sentTexts", () => {
  it("会話の発言とフロントから送った文を、時刻の順に並べる。時刻の無い発言は並びを保つ", () => {
    expect(sentTexts([human("a", 1), human("b", null), human("d", 5)], [input("c", 3), input("e", 6, "failed")], false)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("続けて同じ文は 1 つにまとめ、離れた同じ文は残す", () => {
    expect(sentTexts([human("a", 1), human("a", 2), human("b", 3), human("a", 4)], [], false)).toEqual(["a", "b", "a"]);
  });

  it("渡した文を、会話の発言と二重に並べない。読み込んだ会話に無ければ並べる", () => {
    expect(sentTexts([human("端末の文", 2), human("フロントの文", 3, true)], [input("フロントの文", 1, "delivered"), input("前の文", 0, "delivered")], false)).toEqual(["前の文", "端末の文", "フロントの文"]);
  });

  it("問いへの答え・文の無い発言・応答を止めた印は入れない", () => {
    expect(sentTexts([human("", 1), human("[Request interrupted by user for tool use]", 2)], [input("答え", 3, "pending", "qst_1")], false)).toEqual([]);
  });
});

describe("nd-factory の仕組みが組んだ文（#1085）", () => {
  const agentUnit = (text: string, second: number): DisplayUnit => ({ ...human(text, second), agent: { origin: "ask_conversation", by: "ops" } }) as DisplayUnit;
  const agentInput = (text: string, second: number) => ({ ...input(text, second, "delivered"), origin: "ask_conversation" as const });

  it("人が送った文の履歴に入れない", () => {
    expect(sentTexts([human("打った文", 1), agentUnit("決まった文", 2)], [agentInput("決まった文", 0), agentInput("届く前の決まった文", 3)], false)).toEqual(["打った文"]);
  });

  it("エージェントの文はエージェントの発言にだけ当て、人の文は人の発言にだけ当てる", () => {
    const sent = [agentInput("同じ文", 1), input("同じ文", 2, "delivered")];
    const found = matchDelivered([human("同じ文", 3, true), agentUnit("同じ文", 4)], sent, false).byUnit;
    expect([found.get("同じ文-3"), found.get("同じ文-4")]).toEqual([sent[1], sent[0]]);
  });
});

describe("matchDelivered", () => {
  const landed = (units: readonly DisplayUnit[], inputs: readonly ReturnType<typeof input>[], hasOlder = false) => {
    const found = matchDelivered(units, inputs, hasOlder).landed;
    return inputs.map((one) => found.has(one));
  };

  it("渡した文は、フロントから送った発言として会話に出たときだけ載ったとする。端末で打った同じ文では載ったとしない", () => {
    const sent = [input("続けて", 1, "delivered")];
    expect(landed([], sent)).toEqual([false]);
    expect(landed([human("続けて", 2)], sent)).toEqual([false]);
    expect(landed([human("続けて\n", 2, true)], sent)).toEqual([true]);
  });

  it("同じ文を続けて 2 回送ると、2 回目は、2 つ目の発言が出るまで載ったとしない", () => {
    const sent = [input("続けて", 1, "delivered"), input("続けて", 2, "delivered")];
    expect(landed([human("続けて", 3, true)], sent)).toEqual([true, false]);
    expect(landed([human("続けて", 3, true), human("続けて", 5, true)], sent)).toEqual([true, true]);
  });

  it("送った記録の残っていない前の同じ発言では、載ったとしない。PC の時計が少し遅れていても照らせる", () => {
    const sent = [{ ...input("続けて", 0, "delivered"), created_at: "2026-01-02T01:00:00.000Z" }];
    expect(landed([human("続けて", 3, true)], sent)).toEqual([false]);
    expect(landed([{ ...human("続けて", 3, true), at: "2026-01-02T00:59:00.000Z" } as DisplayUnit], sent)).toEqual([true]);
  });

  it("まだ読み込んでいない前の会話があれば、読み込んだ会話より前に送った文は載ったとし、後の同じ文の発言を取らない", () => {
    const sent = [input("続けて", 1, "delivered"), input("続けて", 11, "delivered")];
    expect(landed([human("a", 10)], sent, true)).toEqual([true, false]);
    expect(landed([human("a", 10), human("続けて", 12, true)], sent, true)).toEqual([true, true]);
    expect(landed([human("a", 10)], sent, false)).toEqual([false, false]);
  });
});

// Claude Code は、知らせに包む文の中の山かっこの語の前に \\ を足して会話ログに書くことがある（#1418）
describe("会話ログで書き換わった文", () => {
  const typed = "「流し始めました: <status>」の形で答えて";
  const logged = "「流し始めました: <\\status>」の形で答えて";

  it("<status> が <\\status> で載ったときは載ったとし、違う文だけが載ったときは載ったとしない", () => {
    const sent = [input(typed, 1, "delivered")];
    expect(matchDelivered([human(logged, 2, true)], sent, false).landed.has(sent[0]!)).toBe(true);
    expect(matchDelivered([human("「流し始めました: <\\state>」の形で答えて", 2, true)], sent, false).landed.has(sent[0]!)).toBe(false);
  });

  it("入力欄の履歴には、打ったとおりの文を 1 つだけ入れる", () => {
    expect(sentTexts([human(logged, 2, true)], [input(typed, 1, "delivered")], false)).toEqual([typed]);
  });
});

describe("moveRecall", () => {
  it("前へたどって戻ると、書きかけの文に着く。両端の先へは移らない", () => {
    const start = startRecall(["a", "b"], "書きかけ");
    expect(moveRecall(start, "書きかけ", 1)).toBeNull();
    const b = moveRecall(start, "書きかけ", -1)!;
    const a = moveRecall(b, "b", -1)!;
    expect([b.texts[b.at], a.texts[a.at]]).toEqual(["b", "a"]);
    expect(moveRecall(a, "a", -1)).toBeNull();
    const back = moveRecall(moveRecall(a, "a", 1)!, "b", 1)!;
    expect(back.texts[back.at]).toBe("書きかけ");
  });

  it("履歴の文を直しても、元の並びと書きかけの文は変わらず、直した文はたどっている間だけ残る", () => {
    const sent = ["a", "b"];
    const b = moveRecall(startRecall(sent, "書きかけ"), "書きかけ", -1)!;
    const a = moveRecall(b, "b を直した", -1)!;
    const again = moveRecall(a, "a", 1)!;
    expect(again.texts[again.at]).toBe("b を直した");
    expect(sent).toEqual(["a", "b"]);
    expect(draftOf(again)).toBe("書きかけ");
  });
});
