import { afterEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext, type FeatureFlagValues } from "../src/app/feature-flags.ts";
import { type SafetyChoices, SafetyChoicesContext } from "../src/screens/local/safety-card.tsx";
import { ToolCallCard, NO_SUBAGENTS } from "../src/screens/local/tool-view.tsx";
import { safetyResultOf } from "../src/transcript/safety.ts";
import { shownUnits } from "../src/transcript/shown.ts";
import type { AssistantBlock, AssistantUnit, ToolResult } from "../src/transcript/types.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// 守りの検査の結果のカードと、別の道を選ぶ操作（docs/nd-factory/beginner-mode.md の「止めるときに出すもの」、#1711）

afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
});

const STOP = {
  rule: "request_interval",
  level: "stop",
  where: "https://shop.example.com/items",
  received: "値段の変化を追いたいのですね。良い題材です",
  reason: "短い間隔だと、相手のサーバーが重くなり、アクセスを止められることがあります",
  alternatives: ["公式の API を、利用の上限の中で間隔を空けて使う", "配布されているデータを使う"],
  next_step: "使える API を探し、1 分に 1 回の形で作る",
};
const CARE = {
  rule: "monthly_cost",
  level: "care",
  received: "毎日動かしたいのですね",
  reason: "月の費用の見積もりが 5 ドルを超えます",
  alternatives: ["1 日 1 回だけ動く形に変える"],
  next_step: "動かす回数を決める",
};

const resultOf = (json: unknown, isError = false): ToolResult => ({ isError, parts: [{ type: "text", text: `検査しました\n${JSON.stringify(json)}\n` }] });
const safety = (verdict: string, items: readonly unknown[]) => ({ tool: "safety", metrics: { enabled: true, phase: "design", verdict }, items });
const bash = (result: ToolResult | null, id = "toolu_s"): Extract<AssistantBlock, { type: "tool_use" }> => ({
  type: "tool_use",
  id,
  name: "Bash",
  input: { command: "ndf safety check design --plan plan.json" },
  result,
  resultAgentId: null,
});

describe("safetyResultOf", () => {
  it("止める結果は、止めるものを先に並べて 4 つの欄を読む", () => {
    expect(safetyResultOf(resultOf(safety("stop", [CARE, STOP])))).toEqual({
      verdict: "stop",
      findings: [
        { rule: STOP.rule, level: "stop", where: STOP.where, received: STOP.received, reason: STOP.reason, alternatives: STOP.alternatives, nextStep: STOP.next_step },
        { rule: CARE.rule, level: "care", where: null, received: CARE.received, reason: CARE.reason, alternatives: CARE.alternatives, nextStep: CARE.next_step },
      ],
    });
  });

  it.each([
    ["通す", safety("pass", [])],
    ["調べていない（フラグが Off）", { tool: "safety", metrics: { enabled: false }, items: [] }],
    ["ほかの命令の結果", { ...safety("stop", [STOP]), tool: "run" }],
    ["別の道が無い", safety("stop", [{ ...STOP, alternatives: [] }])],
    ["別の道に空の文がある", safety("stop", [{ ...STOP, alternatives: ["公式の API", " "] }])],
    ["受け止めが空白だけ", safety("stop", [{ ...STOP, received: "  " }])],
    ["理由が無い", safety("stop", [{ ...STOP, reason: undefined }])],
    ["次の一歩が無い", safety("stop", [{ ...STOP, next_step: "" }])],
    ["欠けた項目が 1 つ混ざる", safety("stop", [CARE, { ...STOP, next_step: "" }])],
  ])("%s ならカードにしない", (_, json) => {
    expect(safetyResultOf(resultOf(json))).toBeNull();
  });

  it("失敗した実行・まだ結果の無い実行はカードにしない", () => {
    expect(safetyResultOf(resultOf(safety("stop", [STOP]), true))).toBeNull();
    expect(safetyResultOf(null)).toBeNull();
  });

  const printed = (...lines: readonly unknown[]): ToolResult => ({ isError: false, parts: [{ type: "text", text: lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") }] });
  const [PASS, CARES, STOPS] = [safety("pass", []), safety("care", [CARE]), safety("stop", [STOP])];
  const older = (verdict: "care" | "stop") => safety(verdict, [{ ...(verdict === "stop" ? STOP : CARE), rule: "older" }]);

  it.each<[string, readonly unknown[], string, string]>([
    ["後ろに別の出力が続く", [STOPS, "exit=0", { ok: true }], "stop", STOP.rule],
    ["止めるの後ろに通すが続く", [STOPS, PASS], "stop", STOP.rule],
    ["気をつけるの後ろに通すが続く", [CARES, PASS], "care", CARE.rule],
    ["止めるの後ろに気をつけるが続く", [STOPS, CARES], "stop", STOP.rule],
    ["気をつけるの後ろに止めるが続く", [CARES, STOPS], "stop", STOP.rule],
    ["止めるが 2 つある", [older("stop"), STOPS, CARES], "stop", STOP.rule],
    ["気をつけるが 2 つある", [older("care"), CARES, PASS], "care", CARE.rule],
  ])("%s結果は、一番厳しいもののうち後ろのほうを読む", (_, lines, verdict, rule) => {
    const found = safetyResultOf(printed(...lines));
    expect(found?.verdict).toBe(verdict);
    expect(found?.findings.map((finding) => finding.rule)).toEqual([rule]);
  });

  it("すべて「通す」か、形の合わない行だけの結果はカードにしない", () => {
    expect(safetyResultOf(printed(PASS, PASS, "exit=0"))).toBeNull();
    expect(safetyResultOf(printed(safety("stop", []), { ok: true }, "exit=0"))).toBeNull();
  });
});

describe("会話の流れの中の置き場所", () => {
  const unit = (blocks: AssistantBlock[]): AssistantUnit => ({ kind: "assistant", key: "a1", at: null, lastAt: null, model: null, blocks, source: { lines: [0] } });
  const other = bash({ isError: false, parts: [{ type: "text", text: "ok" }] }, "toolu_ls");

  it("止める結果はツールの実行の 1 行に畳まず、自分のカードで出す", () => {
    const shown = shownUnits([unit([other, bash(resultOf(safety("stop", [STOP])))])], false, true);
    expect(shown.map((u) => u.kind)).toEqual(["tool_group", "assistant"]);
  });

  it("カードを出さない間（トグルが Off）は、止める結果も、ほかのツールの実行と同じく 1 行に畳む", () => {
    const shown = shownUnits([unit([other, bash(resultOf(safety("stop", [STOP])))])], false, false);
    expect(shown.map((u) => u.kind)).toEqual(["tool_group"]);
  });

  it("通す結果は、ほかのツールの実行と同じく 1 行に畳む", () => {
    const shown = shownUnits([unit([other, bash(resultOf(safety("pass", [])))])], false, true);
    expect(shown.map((u) => u.kind)).toEqual(["tool_group"]);
  });
});

describe("SafetyCard", () => {
  const ON: FeatureFlagValues = new Map([["guide.safety_check", true]]);
  const draw = (block: Extract<AssistantBlock, { type: "tool_use" }>, choices: SafetyChoices | null, flags = ON) =>
    render(
      <FeatureFlagsContext value={flags}>
        <SafetyChoicesContext value={choices}>
          <ToolCallCard block={block} images={{ load: () => Promise.reject(new Error("読まない")) }} subagents={NO_SUBAGENTS} />
        </SafetyChoicesContext>
      </FeatureFlagsContext>,
    ).host;
  const choicesOf = (over: Partial<SafetyChoices> = {}): SafetyChoices => ({ inputs: [], online: true, busy: false, choose: vi.fn(), ...over });

  it("受け止め・理由・別の道・次の一歩の順に出す", () => {
    const host = draw(bash(resultOf(safety("stop", [STOP]))), choicesOf());
    const card = host.querySelector(".nd-safety-card");
    expect(card?.getAttribute("data-verdict")).toBe("stop");
    const parts = [...(card?.querySelectorAll("[data-part]") ?? [])].map((el) => el.getAttribute("data-part"));
    expect(parts).toEqual(["received", "reason", "alternatives", "next-step"]);
    expect(card?.querySelector('[data-part="alternatives"]')?.textContent).toContain(STOP.alternatives[1]);
  });

  it("止めた作り方の別の道を選ぶと、その道で進める文を確認なしで送る", () => {
    const choices = choicesOf();
    const host = draw(bash(resultOf(safety("stop", [STOP]))), choices);
    click(host.querySelector(`button[aria-label="この道で進める: ${STOP.alternatives[0]}"]`));
    expect(choices.choose).toHaveBeenCalledTimes(1);
    const text = vi.mocked(choices.choose).mock.calls[0]?.[0] ?? "";
    expect(text).toContain(STOP.alternatives[0]);
    expect(text).toContain(STOP.reason);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("選んだ道を送った後は、選んだ印を出し、選ぶボタンを消す。取り下げたらまた選べる", () => {
    const choose = vi.fn<(text: string) => void>();
    const host0 = draw(bash(resultOf(safety("stop", [STOP]))), choicesOf({ choose }));
    click(host0.querySelector(`button[aria-label="この道で進める: ${STOP.alternatives[1]}"]`));
    const sent = choose.mock.calls[0]?.[0] ?? "";
    const input = (state: "pending" | "withdrawn") => ({ input_id: "inp_01935b4e-7c2a-7d10-8f3e-000000001711", question_id: null, answers: [sent], state, created_at: "2026-01-02T00:00:00.000Z" }) as SafetyChoices["inputs"][number];

    const chosen = draw(bash(resultOf(safety("stop", [STOP]))), choicesOf({ inputs: [input("pending")] }));
    expect(buttonNamed(chosen, "この道で進める")).toBeUndefined();
    const marked = [...chosen.querySelectorAll('[data-part="alternatives"] li')].filter((li) => li.textContent?.includes("この道を選びました"));
    expect(marked.map((li) => li.textContent)).toEqual([expect.stringContaining(STOP.alternatives[1]!)]);

    const withdrawn = draw(bash(resultOf(safety("stop", [STOP]))), choicesOf({ inputs: [input("withdrawn")] }));
    expect(withdrawn.querySelectorAll('button[aria-label^="この道で進める"]')).toHaveLength(2);
  });

  it("気をつける結果は別の道を並べるだけで、選ぶボタンを出さない", () => {
    const host = draw(bash(resultOf(safety("care", [CARE]))), choicesOf());
    expect(host.querySelector(".nd-safety-card")?.textContent).toContain(CARE.alternatives[0]);
    expect(buttonNamed(host, "この道で進める")).toBeUndefined();
  });

  it("送れない会話（読むだけ）では、止めた結果も選ぶボタンを出さない", () => {
    const host = draw(bash(resultOf(safety("stop", [STOP]))), null);
    expect(host.querySelector(".nd-safety-card")).not.toBeNull();
    expect(buttonNamed(host, "この道で進める")).toBeUndefined();
  });

  it("つながっていない間は押せない", () => {
    const host = draw(bash(resultOf(safety("stop", [STOP]))), choicesOf({ online: false }));
    expect([...host.querySelectorAll<HTMLButtonElement>('button[aria-label^="この道で進める"]')].every((b) => b.disabled)).toBe(true);
  });

  it.each<[string, FeatureFlagValues]>([
    ["Off の", new Map([["guide.safety_check", false]])],
    ["届いていない", new Map()],
  ])("トグル guide.safety_check が%s間は、止めた結果もふつうのツールの行で出す", (_, flags) => {
    const host = draw(bash(resultOf(safety("stop", [STOP]))), choicesOf(), flags);
    expect(host.querySelector(".nd-safety-card")).toBeNull();
    expect(host.querySelector(".nd-tool-card")).not.toBeNull();
    expect(buttonNamed(host, "この道で進める")).toBeUndefined();
  });

  it("カードにできない結果は、ふつうのツールの行で出す", () => {
    const host = draw(bash(resultOf(safety("stop", [{ ...STOP, alternatives: [] }]))), choicesOf());
    expect(host.querySelector(".nd-safety-card")).toBeNull();
    expect(host.querySelector(".nd-tool-card")).not.toBeNull();
  });
});
