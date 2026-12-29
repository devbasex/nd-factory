import type { RequirementsDraft } from "@nd-factory/contracts/onboarding";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RequirementsAnswers, RequirementsAnswersContext } from "../src/screens/local/requirements-card.tsx";
import { NO_SUBAGENTS, ToolCallCard } from "../src/screens/local/tool-view.tsx";
import { latestDraftOf } from "../src/transcript/requirements-draft.ts";
import { shownUnits } from "../src/transcript/shown.ts";
import type { AssistantBlock, AssistantUnit, DisplayUnit } from "../src/transcript/types.ts";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";

// 要件の案のカード（docs/nd-factory/onboarding.md の「要件の案を見せて決める」）

afterEach(unmountAll);

const DRAFT: RequirementsDraft = {
  card: "onboarding_requirements",
  headings: { what: "作るもの", usage: "遊び方", first: "最初に作る範囲", later: "後で足すもの" },
  body: { what: "ゲーム", usage: "遊ぶ", first: ["動く"], later: ["音"] },
  ai_decided: ["主役: 動物"],
  repository: null,
};
type Block = Extract<AssistantBlock, { type: "tool_use" }>;
const block = (over: Partial<RequirementsDraft["body"]> = {}, id = "toolu_1"): Block => ({
  type: "tool_use",
  id,
  name: "Bash",
  input: {},
  result: { isError: false, parts: [{ type: "text", text: JSON.stringify({ ...DRAFT, body: { ...DRAFT.body, ...over } }) }] },
  resultAgentId: null,
});
const unit = (one: Block): AssistantUnit => ({ kind: "assistant", key: one.id, at: null, lastAt: null, model: null, blocks: [one], source: { lines: [] } });
const human = (text: string): DisplayUnit => ({ kind: "human", key: text, at: null, text, images: [], source: { lines: [] } });

const answersOf = (over: Partial<RequirementsAnswers> = {}): RequirementsAnswers => ({
  latest: { id: "toolu_1", answered: false },
  sending: false,
  online: true,
  busy: false,
  send: vi.fn(),
  kept: { read: () => null, write: () => {} },
  ...over,
});
const draw = (one: Block, answers: RequirementsAnswers | null) =>
  render(
    <RequirementsAnswersContext value={answers}>
      <ToolCallCard block={one} images={{ load: () => Promise.reject(new Error("読まない")) }} subagents={NO_SUBAGENTS} />
    </RequirementsAnswersContext>,
  ).host;
const begin = (host: ParentNode) => [...host.querySelectorAll("button")].find((b) => b.textContent === "作り始める");

describe("要件の案のカード", () => {
  it("6 件以上なら減らすことを勧めるが、止めない", () => {
    const many = draw(block({ first: ["1", "2", "3", "4", "5", "6"] }), answersOf());
    expect(many.querySelector('[data-part="many"]')).not.toBeNull();
    expect(begin(many)?.disabled).toBe(false);
    expect(draw(block({ first: ["1", "2", "3", "4", "5"] }), answersOf()).querySelector('[data-part="many"]')).toBeNull();
  });

  it.each([
    ["最初に作る範囲が空", { first: [] }],
    ["最初に作る範囲が空白の行だけ", { first: [" "] }],
    ["作るものが空", { what: "" }],
    ["見出しと読まれる行がある", { usage: "遊ぶ\n## 別の見出し" }],
    ["会話で送れる長さを超える", { usage: "あ".repeat(4_000) }],
  ])("%sなら、理由を出して作り始められない", (_name, body) => {
    const host = draw(block(body), answersOf());
    expect(begin(host)?.disabled).toBe(true);
    expect(host.querySelectorAll('[data-part="problem"]')).toHaveLength(1);
  });

  it("行をもう一方へ移し、残した書きかけから、戻ったときも続けて直せる", () => {
    const write = vi.fn();
    const host = draw(block(), answersOf({ kept: { read: () => null, write } }));
    click(host.querySelector('button[aria-label="最初の範囲にする: 音"]'));
    const moved = { ...DRAFT.body, first: ["動く", "音"], later: [] };
    expect(write).toHaveBeenLastCalledWith("requirements:toolu_1", moved);
    const send = vi.fn();
    const back = draw(block(), answersOf({ send, kept: { read: () => moved, write } }));
    click(begin(back) ?? null);
    expect(send).toHaveBeenCalledWith(expect.stringMatching(/^この要件で作り始めてください。[\s\S]*- 動く\n- 音\n/));
  });

  it("「もう少し話す」は、直した文に、直したいことを添えて送る", () => {
    const send = vi.fn();
    const host = draw(block(), answersOf({ send }));
    const labelled = (text: string) => [...host.querySelectorAll<HTMLTextAreaElement>("input, textarea")].find((e) => e.labels?.[0]?.textContent?.includes(text));
    typeInto(labelled("作るもの"), "星を集めるゲーム");
    click(buttonNamed(host, "もう少し話す"));
    typeInto(labelled("直したいこと"), "敵も出したい");
    click(buttonNamed(host, "送信"));
    expect(send).toHaveBeenCalledWith(expect.stringMatching(/^要件の案を直してください。\n敵も出したい\n\n## 作るもの\n\n星を集めるゲーム\n/));
  });

  it("前の案・送っている案・送った案では、作り始めるボタンを使えない", () => {
    expect(begin(draw(block(), answersOf({ latest: { id: "toolu_2", answered: false } })))).toBeUndefined();
    expect(begin(draw(block(), answersOf({ latest: { id: "toolu_1", answered: true } })))).toBeUndefined();
    expect(begin(draw(block(), answersOf({ sending: true })))?.closest("[hidden]")).not.toBeNull();
  });

  it("送れない会話では、読むだけにする", () => {
    const host = draw(block(), null);
    expect(begin(host)).toBeUndefined();
    expect(host.querySelector("fieldset")?.disabled).toBe(true);
    expect(buttonNamed(host, "もう少し話す")).toBeUndefined();
  });
});

describe("要件の案の読み方", () => {
  it("ツールの実行の 1 行にまとめず、カードで出す", () => {
    expect(shownUnits([unit(block())], false).map((u) => u.kind)).toEqual(["assistant"]);
  });

  it("最後の案だけを直せるものとし、その後にカードから送った文があれば答えたものとする", () => {
    const [old, last] = [unit(block({}, "toolu_1")), unit(block({}, "toolu_2"))];
    expect(latestDraftOf([old, human("送る文 1"), last], ["送る文"])).toEqual({ id: "toolu_2", answered: false });
    expect(latestDraftOf([old, last, human("ほかの話")], ["送る文"])).toEqual({ id: "toolu_2", answered: false });
    expect(latestDraftOf([last, human("送る文 2")], ["送る文"])).toEqual({ id: "toolu_2", answered: true });
    expect(latestDraftOf([human("送る文")], ["送る文"])).toBeNull();
  });
});
