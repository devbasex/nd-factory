import { describe, expect, it } from "vitest";
import type { MessageKey } from "../src/i18n/translate.ts";
import type { LocalInput } from "../src/screens/local/question-answer.tsx";
import { placeSent, type SentContext } from "../src/screens/local/sent-rows.ts";
import type { DisplayUnit } from "../src/transcript/types.ts";

// 会話の流れに出す、送った文の行（#1044）。押した時点から会話に載った後まで、同じ鍵の行で状態だけを移す

const AT = "2026-01-02T00:00:00.000Z";
const NOW = Date.parse(AT) + 1_000;
const input = (n: number, state: string): LocalInput => ({ input_id: `inp_${n}`, question_id: null, answers: [`文 ${n}`], state, created_at: AT }) as unknown as LocalInput;
const screenUnit = (text: string): DisplayUnit => ({ kind: "human", key: `u-${text}`, at: "2026-01-02T00:00:01.000Z", text, images: [], fromScreen: true, source: { lines: [0] } });
const context = (over: Partial<SentContext> = {}): SentContext => ({ now: NOW, working: false, stopped: false, delayReason: "local.message.delay.waiting" as MessageKey, keys: new Map(), ...over });
const labels = (placed: ReturnType<typeof placeSent>) => placed.tail.map((row) => [row.text, row.mark.badge.labelKey, row.mark.note]);

describe("placeSent", () => {
  it("応答の途中に送った文は、PC が受け取ると送ったと出し、会話ログに載ると読んだと出す。読むのがいつかの注記は最後の行に 1 回だけ出す", () => {
    const working = context({ working: true });
    expect(labels(placeSent([], [input(1, "pending"), input(2, "pending")], false, null, working))).toEqual([
      ["文 1", "local.message.pending", null],
      ["文 2", "local.message.pending", "local.message.delay.working"],
    ]);
    expect(labels(placeSent([], [input(1, "claimed")], false, null, working))).toEqual([["文 1", "local.message.claimed", "local.message.delay.working"]]);
    expect(labels(placeSent([], [input(1, "delivered")], false, null, working))).toEqual([["文 1", "local.message.delivered", null]]);
  });

  it("押してから一覧に出るまでの文は、押した時点の鍵で末尾に出し、一覧に出た後も同じ鍵を使う", () => {
    const sending = { key: "sent:new-1", text: "文 1", images: 0, at: AT, inputId: null };
    expect(placeSent([], [], false, sending, context()).tail.map((row) => [row.key, row.mark.badge.labelKey])).toEqual([["sent:new-1", "local.message.pending"]]);
    const keys = new Map([["inp_1", "sent:new-1"]]);
    const listed = placeSent([], [input(1, "pending")], false, { ...sending, inputId: "inp_1" }, context({ keys }));
    expect(listed.tail.map((row) => row.key)).toEqual(["sent:new-1"]);
  });

  it("「会話に対処を頼む」の文は、末尾の行にも出所を持ち、人の文には持たせない（#1085）", () => {
    const asked = { ...input(1, "pending"), origin: "ask_conversation" } as LocalInput;
    expect(placeSent([], [asked, input(2, "pending")], false, null, context()).tail.map((row) => row.origin)).toEqual(["ask_conversation", undefined]);
  });

  it("会話に載った文は末尾に並べず、載った発言に同じ鍵と読んだ印を添える", () => {
    const keys = new Map([["inp_1", "sent:new-1"]]);
    const placed = placeSent([screenUnit("文 1")], [input(1, "delivered")], false, null, context({ keys }));
    expect(placed.tail).toEqual([]);
    expect(placed.byUnit.get("u-文 1")).toEqual({ key: "sent:new-1", mark: { badge: { tone: "done", labelKey: "local.message.delivered" }, note: null } });
  });

  it("目安の時間を過ぎた文があれば、届かない理由を最後の行に出す。停止中と取り下げた文は出さない", () => {
    const late = context({ now: Date.parse(AT) + 60_000, working: true, delayReason: "local.message.delay.offline" as MessageKey });
    expect(labels(placeSent([], [input(1, "pending"), input(2, "withdrawn")], false, null, late))).toEqual([["文 1", "local.message.pending", "local.message.delay.offline"]]);
    expect(labels(placeSent([], [input(1, "pending")], false, null, { ...late, stopped: true }))).toEqual([["文 1", "local.message.pending", null]]);
  });
});
