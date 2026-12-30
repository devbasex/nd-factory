// @vitest-environment jsdom
import { type LocalQuestion, localQuestionDigest } from "@nd-factory/contracts/local-question";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTranslator, type MessageKey } from "../src/i18n/translate.ts";
import { NO_KEPT_DRAFTS } from "../src/screens/local/kept-draft.ts";
import { MessageComposer } from "../src/screens/local/message-composer.tsx";
import { type LocalInput, type QuestionAnswers, QuestionAnswersContext } from "../src/screens/local/question-answer.tsx";
import { QuestionCard } from "../src/screens/local/question-card.tsx";
import { placeSent, type SentContext } from "../src/screens/local/sent-rows.ts";
import { SentState } from "../src/screens/local/sent-state.tsx";
import { NOW, render, unmountAll } from "./support/render.tsx";

// 端末に渡らない答えと命令の、待たせている理由・渡せなかった理由と、次にすること（#3560。docs/nd-factory/refusal-rules.md）

afterEach(unmountAll);

const AT = new Date(NOW).toISOString();
const HELD = { state: "pending", held: { result: "held", reason: "terminal_draft", next: "unblock" } } as const;
const EXPIRED = { state: "failed", failure: "not_delivered", cause: "wait_expired" } as const;
const CLOSED = { state: "failed", failure: "not_delivered", cause: "question_closed" } as const;
const input = (over: Partial<LocalInput>): LocalInput => ({ input_id: "inp_1", question_id: null, answers: ["/clear"], state: "pending", created_at: AT, ...over }) as LocalInput;

describe("送った命令の行", () => {
  const context: SentContext = { now: NOW, working: false, stopped: false, held: false, delayReason: "local.message.delay.waiting", wait: { block: null, refusal: null }, keys: new Map() };
  const shown = (over: Partial<LocalInput>, at: Partial<SentContext> = {}) => {
    const [row] = placeSent([], [input(over)], false, null, { ...context, ...at }).tail;
    return render(<SentState mark={row!.mark} />).host.textContent;
  };

  it("書きかけの文を待つ間は、送った直後から、理由と次にすることを出す", () => {
    expect(shown(HELD)).toContain("ターミナルに書きかけの文があります。送るか消すと渡します");
    expect(shown({ state: "pending" })).not.toContain("書きかけ");
  });

  it.each<MessageKey>(["local.message.delay.offline", "local.message.delay.paused", "local.message.delay.resting", "local.control.paused.held"])("PC につながらないか止めている間（%s）は、先に片付けるそちらを出す", (block) => {
    const text = shown(HELD, { delayReason: block, wait: { block, refusal: null }, now: NOW + 60_000 });
    expect(text).toContain(createTranslator("ja")(block));
    expect(text).not.toContain("書きかけ");
  });

  it("渡す期限を過ぎたら、止まった会話でも、理由と次にすることを出す", () => {
    for (const stopped of [false, true]) expect(shown(EXPIRED, { stopped })).toMatch(/送れませんでした.*渡す期限が過ぎた.*もう一度送ってください/);
  });

  it("入力欄の上の 1 行にも、同じ理由を出す", () => {
    const lineOf = (over: Partial<LocalInput>) => {
      const props = { inputs: [input(over)], landed: new Set<LocalInput>(), history: () => [], online: true, busy: false, takesImages: false, working: false, stopped: false, resumable: true, now: NOW, delayReason: "local.message.delay.waiting" as const, send: vi.fn(), withdraw: vi.fn(), approvalPath: null, stop: null, stopState: null, activity: null };
      return render(<MessageComposer {...props} />).host.querySelector('form > [data-part="sent"]')?.textContent ?? "";
    };
    expect(lineOf(EXPIRED)).toMatch(/送れませんでした.*渡す期限が過ぎた/);
  });
});

describe("質問への回答", () => {
  const questions: LocalQuestion[] = [{ question: "どちらにしますか", header: null, multiSelect: false, options: [{ label: "A", description: null, preview: null }, { label: "B", description: null, preview: null }] }];
  const id = `${localQuestionDigest(questions)}-${NOW}`;
  const show = (over: Partial<LocalInput>, { open = true, held = false, result = null }: { open?: boolean; held?: boolean; result?: unknown } = {}) => {
    const answers: QuestionAnswers = { openQuestions: open ? [id] : [], inputs: [input({ question_id: id, answers: ["A"], ...over })], online: true, held, busy: false, send: () => {}, withdraw: () => {}, draft: null, kept: NO_KEPT_DRAFTS };
    const block = { type: "tool_use", id: "t", name: "AskUserQuestion", input: { questions: [{ question: "どちらにしますか", options: [{ label: "A" }, { label: "B" }] }] }, result, resultAgentId: null } as never;
    return render(<QuestionAnswersContext value={answers}><QuestionCard block={block} /></QuestionAnswersContext>).host;
  };

  it("書きかけの文を待つ間は、理由と次にすることを出し、取り下げられる", () => {
    const host = show(HELD);
    expect(host.textContent).toContain("PC のターミナルに書きかけの文があるため、まだ渡していません。ターミナルで書きかけの文を消すと渡します");
    expect(host.textContent).toContain("取り下げる");
    expect(show({ state: "pending" }).textContent).not.toContain("書きかけ");
    expect(show(HELD, { held: true }).textContent).not.toContain("書きかけ");
  });

  it.each([
    ["まだ回答待ちに見えるカード", null],
    ["ターミナルで先に回答したカード", { text: "B", images: [] }],
  ])("閉じた質問への回答が渡らなければ、%sに、理由と次にすることを出す", (_, result) => {
    const text = show(CLOSED, { open: false, result }).textContent;
    expect(text).toContain("渡せませんでした");
    expect(text).toContain("質問がもう閉じていたため、渡していません。この質問には回答し直せません。伝えたいことがあれば、会話の入力欄から送ってください");
  });

  it("待つ上限を過ぎたら、理由と次にすることを出し、開いている質問にはもう一度答えられる", () => {
    const host = show(EXPIRED);
    expect(host.textContent).toMatch(/待つ上限（24 時間.*）を過ぎた.*もう一度回答してください/);
    expect(host.querySelectorAll('input[type="radio"]').length).toBeGreaterThan(0);
  });

  it("渡った回答のカードには、何も足さない", () => {
    expect(show({ state: "delivered" }, { open: false, result: { text: "A", images: [] } }).querySelector('[data-part="undelivered-answer"]')).toBeNull();
  });
});
