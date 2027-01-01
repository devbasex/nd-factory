import { ONBOARDING_LIMITS, SCENARIOS } from "@nd-factory/contracts/onboarding";
import { describe, expect, it } from "vitest";
import { finishProbing, nextStep, OnboardingAnswerError, recordAnswers, startRequirements } from "../src/onboarding-answers.ts";
import type { RequirementsFile } from "../src/requirements-file.ts";
import { SECRET_SAMPLES } from "./fixtures/secrets.ts";

// オンボーディングの聞き取りと掘り下げの規則（docs/nd-factory/onboarding.md の「聞き取り」「掘り下げ」「途中の状態を残す」）

const game = SCENARIOS.find((s) => s.id === "browser-game")!;
const IDS = game.questions.map((q) => q.id);
const mine = (text: string) => ({ text, ai: false });
const probe = (n: number) => ({ probe: { viewpoint: "gap" as const, question: `問い ${n}`, text: `答え ${n}`, ai: false } });

/** 定義の問いに全部答え、掘り下げを n 問した中身 */
function probed(n: number): RequirementsFile {
  let file = recordAnswers(startRequirements(game), game, "standard", { answers: Object.fromEntries(IDS.map((id) => [id, mine(id)])) });
  for (let i = 0; i < n; i += 1) file = recordAnswers(file, game, "standard", probe(i));
  return file;
}

describe("聞き取り", () => {
  it("定義の順に、答えの無い問いから 4 つまでを出す", () => {
    const next = nextStep(game, startRequirements(game).meta, "standard");
    expect(next).toMatchObject({ step: "ask", number: 1, total: IDS.length });
    expect(next.step === "ask" && next.questions.map((q) => q.id)).toEqual(IDS.slice(0, 4));
  });

  it("作りたいものに答えのある問いを先に渡すと、その問いを飛ばして次を出す", () => {
    const file = recordAnswers(startRequirements(game), game, "standard", { answers: { play: mine("岩をよける"), goal: mine("ぶつかるまで") } });
    const next = nextStep(game, file.meta, "standard");
    expect(next.step === "ask" && next.questions.map((q) => q.id)).toEqual(["look", "control", "save", "share"]);
  });

  it("ビギナーモードでは、beginner の文の無い問いを出さない", () => {
    const next = nextStep(game, startRequirements(game).meta, "beginner");
    expect(next.step === "ask" && next.questions.map((q) => q.id)).toEqual(["play", "look", "goal", "share"]);
  });

  it("シナリオに無い問い・選択肢は書かない", () => {
    expect(() => recordAnswers(startRequirements(game), game, "standard", { answers: { story: mine("x") } })).toThrow(OnboardingAnswerError);
    expect(() => recordAnswers(startRequirements(game), game, "standard", { answers: { play: { text: "x", option: "race", ai: false } } })).toThrow(OnboardingAnswerError);
  });

  it("定義の問いが済むまで、掘り下げを受けない", () => {
    expect(() => recordAnswers(startRequirements(game), game, "standard", probe(0))).toThrow(/定義の問い play/);
  });

  it("会話が消えても、ファイルの答えから、答えていない問いで続く", () => {
    const file = recordAnswers(startRequirements(game), game, "standard", { answers: { play: mine("よける"), look: mine("動物"), control: mine("両方") } });
    const next = nextStep(game, file.meta, "standard");
    expect(next).toMatchObject({ step: "ask", number: 4 });
    expect(next.step === "ask" && next.questions[0]?.id).toBe("goal");
  });
});

describe("掘り下げが終わる 3 つのとき", () => {
  const limit = ONBOARDING_LIMITS.probes.standard;

  it("聞くことが無い（none）なら、上限の前でも要件の案へ進む", () => {
    const done = finishProbing(probed(1), game, "standard", "none", {});
    expect(done.meta.state).toBe("reviewing");
    expect(nextStep(game, done.meta, "standard")).toEqual({ step: "review" });
  });

  it("上限（limit）に達すると次の掘り下げを受けず、limit でだけ終える", () => {
    const full = probed(limit);
    expect(nextStep(game, full.meta, "standard")).toEqual({ step: "review" });
    expect(() => recordAnswers(full, game, "standard", probe(limit))).toThrow(OnboardingAnswerError);
    expect(() => finishProbing(probed(limit - 1), game, "standard", "limit", {})).toThrow(OnboardingAnswerError);
    expect(finishProbing(full, game, "standard", "limit", {}).meta.state).toBe("reviewing");
  });

  it("「ここまででまとめる」（user）なら、聞き取りの途中でも終えられる", () => {
    const halfway = recordAnswers(startRequirements(game), game, "standard", { answers: { play: mine("よける") } });
    const rest = Object.fromEntries(IDS.slice(1).map((id) => [id, { text: `AI の案 ${id}` }]));
    expect(finishProbing(halfway, game, "standard", "user", { decided: { answers: rest } }).meta.state).toBe("reviewing");
  });

  it("聞くことが無い（none）は、AI が決める点が残るときと、定義の問いが残るときには使えない", () => {
    expect(() => finishProbing(probed(0), game, "standard", "none", { decided: { probes: [{ viewpoint: "size", question: "q", text: "t" }] } })).toThrow(OnboardingAnswerError);
    expect(() => finishProbing(startRequirements(game), game, "standard", "none", {})).toThrow(OnboardingAnswerError);
  });
});

describe("上限で残った点", () => {
  it("AI が決めたこと（ai: true）として要件に残り、本人の答えと分かれる", () => {
    const left = { viewpoint: "size" as const, question: "最初の版はステージ 1 つにしますか", text: "ステージ 1 つにする" };
    const done = finishProbing(probed(ONBOARDING_LIMITS.probes.standard), game, "standard", "limit", { decided: { probes: [left] } });
    expect(done.meta.probes.at(-1)).toEqual({ ...left, ai: true });
    expect(done.meta.probes.slice(0, -1).every((p) => !p.ai)).toBe(true);
  });

  it("答えの無い定義の問いを AI が決めずに終えようとすると、書かない", () => {
    const halfway = recordAnswers(startRequirements(game), game, "standard", { answers: { play: mine("よける") } });
    expect(() => finishProbing(halfway, game, "standard", "user", {})).toThrow(/look/);
    const decided = finishProbing(halfway, game, "standard", "user", { decided: { answers: Object.fromEntries(IDS.slice(1).map((id) => [id, { text: "AI の案" }])) } });
    expect(decided.meta.answers["look"]).toEqual({ text: "AI の案", ai: true });
    expect(decided.meta.answers["play"]).toEqual(mine("よける"));
  });
});

describe("ビギナーモードで聞かない問い", () => {
  const easy = recordAnswers(startRequirements(game), game, "beginner", { answers: Object.fromEntries(["play", "look", "goal", "share"].map((id) => [id, mine(id)])) });

  it("次に問うものに、AI が決める問いとして添え、決めるまで終えられない", () => {
    const next = nextStep(game, easy.meta, "beginner");
    expect(next.step === "probe" && next.undecided?.map((q) => q.id)).toEqual(["control", "save"]);
    expect(() => finishProbing(easy, game, "beginner", "none", {})).toThrow(/control・save/);
    const done = finishProbing(easy, game, "beginner", "none", { decided: { answers: { control: { text: "両方" }, save: { text: "残す" } } } });
    expect(done.meta.answers["control"]).toEqual({ text: "両方", ai: true });
  });

  it("通常モードで本人が答えた後に替えても、その答えを AI の案で置き換えない", () => {
    const answered = recordAnswers(easy, game, "standard", { answers: { control: mine("キーボード") } });
    const done = finishProbing(answered, game, "beginner", "none", { decided: { answers: { control: { text: "両方" }, save: { text: "残す" } } } });
    expect(done.meta.answers["control"]).toEqual(mine("キーボード"));
  });
});

describe("秘密の形の文字", () => {
  it("秘密の形の文字がある答えも断らずに残す（#2392）", () => {
    const secret = SECRET_SAMPLES["github_personal_token"] ?? "";
    const file = recordAnswers(startRequirements(game), game, "standard", { answers: { play: mine(`鍵は ${secret}`) } });
    expect(file.meta.answers["play"]?.text).toBe(`鍵は ${secret}`);
  });
});
