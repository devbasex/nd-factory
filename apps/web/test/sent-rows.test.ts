import { describe, expect, it } from "vitest";
import { secretsNoticeText } from "@nd-factory/contracts/secrets-notice";
import { triageReportText } from "@nd-factory/contracts/triage";
import type { MessageKey } from "../src/i18n/translate.ts";
import type { LocalInput } from "../src/screens/local/question-answer.tsx";
import { arrangeFlow, placeSent, type SentContext } from "../src/screens/local/sent-rows.ts";
import type { DisplayUnit } from "../src/transcript/types.ts";

// 会話の流れに出す、送った文の行（#1044）。押した時点から会話に載った後まで、同じ鍵の行で状態だけを移す

const AT = "2026-01-02T00:00:00.000Z";
const NOW = Date.parse(AT) + 1_000;
const input = (n: number, state: string): LocalInput => ({ input_id: `inp_${n}`, question_id: null, answers: [`文 ${n}`], state, created_at: AT }) as unknown as LocalInput;
const screenUnit = (text: string): DisplayUnit => ({ kind: "human", key: `u-${text}`, at: "2026-01-02T00:00:01.000Z", text, images: [], fromScreen: true, source: { lines: [0] } });
const context = (over: Partial<SentContext> = {}): SentContext => ({ now: NOW, working: false, stopped: false, held: false, delayReason: "local.message.delay.waiting" as MessageKey, wait: { block: null, refusal: null }, keys: new Map(), ...over });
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

  it("別のセッションから届いた文は、会話に載る前の行にも送り元の番号を持つ（#1983）", () => {
    const received = { ...input(1, "pending"), origin: "session_message", from_short_id: 12 } as LocalInput;
    expect(placeSent([], [received], false, null, context()).tail).toMatchObject([{ origin: "session_message", fromSession: 12 }]);
  });

  it("シークレットを渡した知らせは、人に見せるものを持つ。渡し直しただけの知らせは並べず、読むのがいつかの注記は人の文に添える（#2032）", () => {
    const given = (n: number, again: boolean, state = "pending") => ({ ...input(n, state), origin: "secrets_given", answers: [secretsNoticeText([{ name: "ACME_TOKEN", kind: "env", again }], [])] }) as LocalInput;
    const { tail } = placeSent([], [input(1, "pending"), given(2, false), given(3, true)], false, null, context({ working: true }));
    expect(tail.map((row) => [row.notice?.names, row.mark.note])).toEqual([
      [undefined, "local.message.delay.working"],
      [["ACME_TOKEN"], null],
    ]);
    // 会話ログに載れば、末尾の行をやめる
    const read = given(2, false, "delivered");
    const unit: DisplayUnit = { kind: "secrets_notice", key: "u-n", at: "2026-01-02T00:00:01.000Z", text: read.answers[0]!, names: ["ACME_TOKEN"], missing: [], source: { lines: [0] } };
    expect(placeSent([unit], [read], false, null, context()).tail).toEqual([]);
  });

  describe("AI に渡せなかったシークレットの知らせ（#2043）", () => {
    const failed = (n: number, over: { failure?: "not_delivered" | "unconfirmed"; missing?: string[]; origin?: string; text?: string } = {}) =>
      ({
        ...input(n, "failed"),
        origin: over.origin ?? "secrets_given",
        answers: [over.text ?? secretsNoticeText([{ name: "ACME_TOKEN", kind: "env", again: false }], over.missing ?? [])],
        ...(over.failure === undefined ? {} : { failure: over.failure }),
      }) as LocalInput;

    it.each([
      ["届いていないと確か", { failure: "not_delivered" }],
      ["届いたか確かめられない", { failure: "unconfirmed" }],
      ["失敗の種類を持たない前の行", {}],
      ["読めない形の文", { failure: "not_delivered", text: "見本: 知らない形" }],
    ] as const)("%s ものは、反映の前から残っていても会話に並べない", (_name, over) => {
      expect(placeSent([], [failed(1, over)], false, null, context()).tail).toEqual([]);
    });

    it("入れられなかった CLI は名前だけを残し、後の発言が来たら末尾から外す。照合の外れには数えない", () => {
      const { tail } = placeSent([], [failed(1, { failure: "not_delivered", missing: ["aws"] })], false, null, context());
      expect(tail.map((row) => row.notice)).toEqual([{ names: [], missing: ["aws"] }]);
      const flow = arrangeFlow([screenUnit("後の文")], tail);
      expect(flow.items.map((item) => ("unit" in item ? item.unit.kind : "notice"))).toEqual(["notice", "human"]);
      expect(flow.misplaced).toEqual([]);
    });

    it("人の文と、ほかの仕組みの文の失敗は、印を付けて並べ、後の発言が来たら末尾から外す（#3592）", () => {
      const human = { ...input(1, "failed"), failure: "not_delivered" } as LocalInput;
      const { tail } = placeSent([], [human, failed(2, { failure: "not_delivered", origin: "ask_conversation" })], false, null, context());
      expect(tail.map((row) => row.mark.badge.labelKey)).toEqual(["local.message.failedShort", "local.message.failedShort"]);
      expect(arrangeFlow([screenUnit("後の文")], tail).items.map((item) => "row" in item)).toEqual([true, true, false]);
    });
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

// 会話に 1 回だけ載った文の吹き出しは 1 つ（#1198）。末尾の行の数と、発言に添える印で確かめる
describe("placeSent: 会話に載った文を二重に出さない（#1198）", () => {
  const sent = (text: string, state: string, second: number): LocalInput =>
    ({ input_id: `inp_${second}`, question_id: null, answers: [text], state, created_at: `2026-01-02T00:00:${String(second).padStart(2, "0")}.000Z` }) as unknown as LocalInput;
  const spoken = (text: string, at: string, key = `u-${at}`): DisplayUnit => ({ kind: "human", key, at, text, images: [], fromScreen: true, source: { lines: [0] } });
  const bubbles = (placed: ReturnType<typeof placeSent>) => ({ marked: [...placed.byUnit.keys()], tail: placed.tail.map((row) => [row.text, row.mark.badge.labelKey]) });

  it("PC が受け取ったまま（渡したと確かめる前）に会話の発言が届いても、末尾に残さず、発言に印を添える", () => {
    const placed = placeSent([spoken(">該当は 2 件です。\n", "2026-01-02T00:00:04.000Z")], [sent(">該当は 2 件です。", "claimed", 1)], false, null, context());
    expect(bubbles(placed)).toEqual({ marked: ["u-2026-01-02T00:00:04.000Z"], tail: [] });
  });

  it("場合 1: 同じ文の入力が 2 行あり、会話に 1 回だけ載ったとき、発言は先の行に当て、先の行は末尾に出さない。後の行は載るまで末尾に出す", () => {
    const placed = placeSent([spoken("続けて", "2026-01-02T00:00:03.000Z")], [sent("続けて", "delivered", 1), sent("続けて", "claimed", 2)], false, null, context());
    expect(bubbles(placed)).toEqual({ marked: ["u-2026-01-02T00:00:03.000Z"], tail: [["続けて", "local.message.claimed"]] });
  });

  it("場合 2: 改行の形・行の終わりと前後の空白が会話ログと違っても、同じ文として照らす", () => {
    const placed = placeSent([spoken("1 行目  \n2 行目\n", "2026-01-02T00:00:03.000Z")], [sent("1 行目\r\n2 行目 ", "delivered", 1)], false, null, context());
    expect(bubbles(placed)).toEqual({ marked: ["u-2026-01-02T00:00:03.000Z"], tail: [] });
  });

  it("場合 3: PC の時計が 5 分まで遅れていても照らし、読み込んでいない前の会話がある間は、読み込んだ会話より前に送った文を末尾に出さない", () => {
    const behind = placeSent([spoken("続けて", "2026-01-01T23:56:00.000Z")], [sent("続けて", "delivered", 1)], false, null, context());
    expect(bubbles(behind)).toEqual({ marked: ["u-2026-01-01T23:56:00.000Z"], tail: [] });
    const older = placeSent([spoken("後の文", "2026-01-02T00:00:30.000Z")], [sent("前の文", "delivered", 1)], true, null, context());
    expect(bubbles(older).tail).toEqual([]);
  });

  it("同じ文を本当に 2 回送り、会話に 2 回載ったときは、2 つの発言にそれぞれ印を添え、末尾には出さない", () => {
    const units = [spoken("続けて", "2026-01-02T00:00:03.000Z"), spoken("続けて", "2026-01-02T00:00:05.000Z")];
    const placed = placeSent(units, [sent("続けて", "delivered", 1), sent("続けて", "claimed", 4)], false, null, context());
    expect(bubbles(placed)).toEqual({ marked: ["u-2026-01-02T00:00:03.000Z", "u-2026-01-02T00:00:05.000Z"], tail: [] });
  });

  it("PC へ渡す前の文は、同じ文の前の発言があっても当てず、末尾に出す", () => {
    const placed = placeSent([spoken("続けて", "2026-01-02T00:00:03.000Z")], [sent("続けて", "pending", 4)], false, null, context());
    expect(bubbles(placed)).toEqual({ marked: [], tail: [["続けて", "local.message.pending"]] });
  });
});

// 読んだのに会話の発言に当てられない文の吹き出しを、後の答えより下に置かない（#1272）
describe("arrangeFlow", () => {
  const sentAt = (n: number, state: string, second: number): LocalInput =>
    ({ input_id: `inp_${n}`, question_id: null, answers: [`文 ${n}`], state, created_at: `2026-01-02T00:00:${String(second).padStart(2, "0")}.000Z` }) as unknown as LocalInput;
  const answer = (second: number): DisplayUnit => ({
    kind: "assistant",
    key: `a-${second}`,
    at: `2026-01-02T00:00:${String(second).padStart(2, "0")}.000Z`,
    lastAt: null,
    model: null,
    blocks: [{ type: "text", text: "答え" }],
    source: { lines: [0] },
  });
  const order = (flow: ReturnType<typeof arrangeFlow>) => flow.items.map((item) => ("unit" in item ? item.unit.key : item.row.text));

  it("読んだのに当てられない文は、送った時刻より後の最初の単位の前に置き、その後の答えより上に出す。置き直した行を返す", () => {
    const units = [answer(1), answer(5), answer(9)];
    const placed = placeSent(units, [sentAt(1, "delivered", 3)], false, null, context());
    const flow = arrangeFlow(units, placed.tail);
    expect(order(flow)).toEqual(["a-1", "文 1", "a-5", "a-9"]);
    expect(flow.misplaced.map((row) => row.inputId)).toEqual(["inp_1"]);
  });

  it("後に単位が無い文と、まだ読まれていない文は末尾に置き、置き直した行にしない", () => {
    const units = [answer(1), answer(5)];
    const read = arrangeFlow(units, placeSent(units, [sentAt(1, "delivered", 7)], false, null, context()).tail);
    expect([order(read), read.misplaced]).toEqual([["a-1", "a-5", "文 1"], []]);
    const claimed = arrangeFlow(units, placeSent(units, [sentAt(1, "claimed", 3)], false, null, context()).tail);
    expect([order(claimed), claimed.misplaced]).toEqual([["a-1", "a-5", "文 1"], []]);
  });

  describe("渡せなかった文（#3592）", () => {
    const flowOf = (units: readonly DisplayUnit[], inputs: readonly LocalInput[], hasOlder = false) => arrangeFlow(units, placeSent(units, inputs, hasOlder, null, context()).tail);
    const report = triageReportText([{ outcome: "answered", title: "見本", repository: "acme/web", issue: null, reason: null }])!;
    const notice = (n: number, second: number, over: Partial<LocalInput> = {}): LocalInput => ({ ...sentAt(n, "failed", second), origin: "ask_conversation", answers: [report], ...over });

    it("送った時刻の位置に置き、後から届いた発言をその下に出す。まだ渡っていない文は末尾に残す", () => {
      const flow = flowOf([answer(1), answer(5), answer(9)], [sentAt(1, "failed", 3), sentAt(2, "pending", 4), sentAt(3, "claimed", 6)]);
      expect(order(flow)).toEqual(["a-1", "文 1", "a-5", "a-9", "文 2", "文 3"]);
      expect(flow.misplaced).toEqual([]);
    });

    it("読み込んだ会話より前に送ったものは、前の会話を読み込むまで並べない", () => {
      const units = [answer(5), answer(9)];
      expect(order(flowOf(units, [sentAt(1, "failed", 3)], true))).toEqual(["a-5", "a-9"]);
      expect(order(flowOf(units, [sentAt(1, "failed", 3)]))).toEqual(["文 1", "a-5", "a-9"]);
    });

    it("返事の要らない知らせは、待っている間も渡せなかったときも並べず、ほかの文だけを出す（#3601）", () => {
      const units = [answer(1), answer(5)];
      const hidden = (["pending", "claimed", "failed"] as const).map((state, i) => notice(i + 1, i + 2, { state }));
      expect(order(flowOf(units, [...hidden, sentAt(9, "pending", 9)]))).toEqual(["a-1", "a-5", "文 9"]);
      expect(order(flowOf(units, hidden))).toEqual(["a-1", "a-5"]);
    });

    it("人の文・別のセッションから届いた文・対処を頼む文は、同じ語があっても今までどおり並べる", () => {
      const inputs = [notice(1, 1, { origin: undefined } as never), notice(2, 1, { origin: "session_message" }), notice(3, 1, { answers: ["対処してください"] })];
      expect(flowOf([], inputs).items).toHaveLength(3);
    });
  });
});
