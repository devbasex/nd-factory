import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import limitsData from "../data/onboarding-limits.json" with { type: "json" };
import {
  ONBOARDING_LIMITS,
  onboardingStepOf,
  readScenario,
  type RequirementsMeta,
  requirementsMeta,
  SCENARIOS,
  ScenarioError,
  scenarioDefinition,
} from "../src/onboarding.ts";

// シナリオの定義の決まり（docs/nd-factory/onboarding.md の「定義の決まり」）と、どこまで進んだかの決め方（「途中の状態を残す」）

const DIR = new URL("../data/scenarios/", import.meta.url);
const files = readdirSync(DIR).filter((f) => f.endsWith(".json"));
const base = (): Record<string, unknown> => structuredClone(JSON.parse(readFileSync(new URL("browser-game.json", DIR), "utf8")) as Record<string, unknown>);
type Raw = { questions: Record<string, unknown>[]; probes: Record<string, unknown>[]; requirements: Record<string, unknown>[] } & Record<string, unknown>;
const broken = (change: (s: Raw) => void): unknown => {
  const raw = base() as Raw;
  change(raw);
  return raw;
};
const option = (id: string) => ({ id, label: { ja: id } });

describe("シナリオの定義のファイル", () => {
  it("data/scenarios/ のどのファイルも決まりに合い、開始のページの一覧に載る", () => {
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) expect(() => readScenario(file.replace(/\.json$/, ""), JSON.parse(readFileSync(new URL(file, DIR), "utf8")))).not.toThrow();
    expect(SCENARIOS.map((s) => `${s.id}.json`).sort()).toEqual([...files].sort());
    expect(SCENARIOS.map((s) => s.id)).toEqual(["browser-game", "phone-game", "free"]);
  });

  it("ファイルの名前と id が違えば落ちる", () => {
    expect(() => readScenario("other", base())).toThrow(ScenarioError);
  });
});

describe("定義の決まりを破ると落ちる", () => {
  it("見本（ブラウザのゲーム）はそのままなら通る", () => {
    expect(scenarioDefinition.safeParse(base()).success).toBe(true);
  });

  it.each<[string, (s: Raw) => void]>([
    ["問いが通常モードの上限を超える", (s) => s.questions.push({ ...s.questions[0], id: "extra" })],
    ["ビギナーモードの問いが上限を超える", (s) => s.questions.forEach((q) => ((q["text"] as Record<string, unknown>)["beginner"] = { ja: "やさしい文" }))],
    ["ビギナーモードの問いが 1 つも無い", (s) => s.questions.forEach((q) => delete (q["text"] as Record<string, unknown>)["beginner"])],
    ["問いの ID が重なる", (s) => (s.questions[1]!["id"] = s.questions[0]!["id"])],
    ["選択肢が 1 個", (s) => (s.questions[0]!["options"] = [option("a")])],
    ["選択肢が 5 個", (s) => (s.questions[0]!["options"] = ["a", "b", "c", "d", "e"].map(option))],
    ["掘り下げの例の選択肢が 1 個", (s) => ((s.probes[0]!["example"] as Record<string, unknown>)["options"] = [option("a")])],
    ["選択肢の ID が重なる", (s) => (s.questions[0]!["options"] = [option("a"), option("a")])],
    ["fills が要件の見出しに無い", (s) => (s.questions[0]!["fills"] = "story")],
    ["fills が無い", (s) => delete s.questions[0]!["fills"]],
    ["文の鍵が言語のコードでない", (s) => (s["name"] = { japanese: "ブラウザのゲーム" })],
    ["文に言語が 1 つも無い", (s) => (s["summary"] = {})],
    ["問いの文が言語の鍵を持たない", (s) => ((s.questions[0]!["text"] as Record<string, unknown>)["standard"] = "どんな遊びにしますか")],
    ["requirements の id を変える", (s) => (s.requirements[1]!["id"] = "play")],
    ["requirements が 3 つ", (s) => s.requirements.pop()],
    ["requirements の順が違う", (s) => s.requirements.reverse()],
    ["size の観点の掘り下げが無い", (s) => (s.probes = s.probes.filter((p) => p["viewpoint"] !== "size"))],
    ["観点が決まった種類でない", (s) => (s.probes[0]!["viewpoint"] = "mood")],
    ["掘り下げの ID が重なる", (s) => (s.probes[1]!["id"] = s.probes[0]!["id"])],
    ["版が 0", (s) => (s["version"] = 0)],
    ["知らないキーがある", (s) => (s["order"] = 1)],
  ])("%s", (_, change) => {
    expect(scenarioDefinition.safeParse(broken(change)).success).toBe(false);
  });
});

describe("ONBOARDING_LIMITS", () => {
  it("掘り下げの上限と最初に作る範囲の目安を、1 つのファイルから読む", () => {
    expect(ONBOARDING_LIMITS).toEqual(limitsData);
    expect(ONBOARDING_LIMITS.probes).toEqual({ standard: 5, beginner: 3 });
    expect(ONBOARDING_LIMITS.first_scope).toBe(5);
  });
});

describe("onboardingStepOf", () => {
  const scenario = SCENARIOS[0]!;
  const meta = (over: Partial<RequirementsMeta> = {}): RequirementsMeta => requirementsMeta.parse({ scenario: scenario.id, version: 1, state: "asking", answers: {}, probes: [], ...over });
  const answered = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { text: "答え", ai: false }]));
  const probe = { viewpoint: "gap" as const, question: "負けた後は", text: "もう一度", ai: false };

  it("答えが無ければ 1 問目から", () => {
    expect(onboardingStepOf(scenario, meta(), "standard")).toMatchObject({ step: "ask", question: { id: "play" }, number: 1, total: 6 });
  });

  it("答えの無い最初の問いへ進む。間が抜けていれば、そこへ戻る", () => {
    expect(onboardingStepOf(scenario, meta({ answers: answered("play", "look") }), "standard")).toMatchObject({ step: "ask", question: { id: "control" }, number: 3 });
    expect(onboardingStepOf(scenario, meta({ answers: answered("play", "control") }), "standard")).toMatchObject({ step: "ask", question: { id: "look" }, number: 2 });
  });

  it("ビギナーモードは beginner の文がある問いだけを数え、モードを替えても答えは残る", () => {
    expect(onboardingStepOf(scenario, meta({ answers: answered("play", "look") }), "beginner")).toMatchObject({ step: "ask", question: { id: "goal" }, number: 3, total: 4 });
  });

  it("定義に無くなった問いの答えは残り、無い問いだけを聞く", () => {
    expect(onboardingStepOf(scenario, meta({ answers: answered("old-question", "play") }), "standard")).toMatchObject({ step: "ask", question: { id: "look" } });
  });

  it("問いが済めば掘り下げへ進み、上限で要件の案になる", () => {
    const all = answered(...scenario.questions.map((q) => q.id));
    expect(onboardingStepOf(scenario, meta({ answers: all }), "standard")).toEqual({ step: "probe", asked: 0, limit: 5 });
    expect(onboardingStepOf(scenario, meta({ answers: all, probes: [probe, probe] }), "standard")).toEqual({ step: "probe", asked: 2, limit: 5 });
    expect(onboardingStepOf(scenario, meta({ answers: all, probes: [probe, probe, probe] }), "beginner")).toEqual({ step: "review" });
  });

  it("状態が要件の案か作り始めたなら、答えに関わらずそこ", () => {
    expect(onboardingStepOf(scenario, meta({ state: "reviewing" }), "standard")).toEqual({ step: "review" });
    expect(onboardingStepOf(scenario, meta({ state: "decided" }), "standard")).toEqual({ step: "decided" });
  });
});
