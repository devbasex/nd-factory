import {
  ONBOARDING_LIMITS,
  type OnboardingMode,
  onboardingStepOf,
  PROBE_VIEWPOINTS,
  questionsFor,
  type RequirementsMeta,
  type ScenarioDefinition,
  type ScenarioQuestion,
} from "@nd-factory/contracts/onboarding";
import { z } from "zod";
import { secretShapeIn } from "./redact.ts";
import type { RequirementsFile } from "./requirements-file.ts";

// オンボーディングの聞き取りと掘り下げの答えを requirements.md の中身へ足す規則（docs/nd-factory/onboarding.md の「聞き取り」「掘り下げ」「途中の状態を残す」）。
// ミッションのセッションの AI が、nd ランタイムの onboarding のコマンドを通して使う。どこまで進んだかは持たず、答えの無い最初の問いで決める（onboardingStepOf）

export class OnboardingAnswerError extends Error {
  override name = "OnboardingAnswerError";
}

/** 1 回にまとめて渡す定義の問いの数。標準の質問（AskUserQuestion）が 1 回に受ける数である */
export const QUESTIONS_AT_ONCE = 4;

/** 掘り下げが終わる 3 つのわけ。聞くことが無い・上限に達した・利用者が「ここまででまとめる」と言った */
export const PROBING_ENDS = ["none", "limit", "user"] as const;
export type ProbingEnd = (typeof PROBING_ENDS)[number];

const answerInput = z.strictObject({ text: z.string().trim().min(1), option: z.string().optional(), ai: z.boolean() });
const probeInput = z.strictObject({ viewpoint: z.enum(PROBE_VIEWPOINTS), question: z.string().trim().min(1), text: z.string().trim().min(1), ai: z.boolean() });

/** 答えを足す入力。定義の問いの答え（問いの ID ごと）か、掘り下げの問い 1 つと答え */
export const answersInput = z.union([z.strictObject({ answers: z.record(z.string(), answerInput) }), z.strictObject({ probe: probeInput })]);
export type AnswersInput = z.infer<typeof answersInput>;

/** 掘り下げを終える入力。答えの無いまま残った問いと点を、AI が推す案で決めたもの */
export const finishInput = z.strictObject({
  decided: z
    .strictObject({
      answers: z.record(z.string(), answerInput.omit({ ai: true })).default({}),
      probes: z.array(probeInput.omit({ ai: true })).default([]),
    })
    .default({ answers: {}, probes: [] }),
});
export type FinishInput = z.input<typeof finishInput>;

/** 始めた時の requirements.md の中身。答えも本文もまだ無い */
export function startRequirements(scenario: ScenarioDefinition): RequirementsFile {
  return { meta: { scenario: scenario.id, version: scenario.version, state: "asking", answers: {}, probes: [] }, body: { what: "", usage: "", first: [], later: [] } };
}

/** 次に問うもの。定義の問いは、答えの無い最初の問いから続けて、まとめて渡せる数まで */
export type NextStep =
  | { step: "ask"; number: number; total: number; questions: readonly ScenarioQuestion[] }
  | { step: "probe"; asked: number; limit: number }
  | { step: "review" }
  | { step: "decided" };

export function nextStep(scenario: ScenarioDefinition, meta: RequirementsMeta, mode: OnboardingMode): NextStep {
  const step = onboardingStepOf(scenario, meta, mode);
  if (step.step !== "ask") return step.step === "probe" ? { step: "probe", asked: step.asked, limit: step.limit } : { step: step.step };
  const unanswered = questionsFor(scenario, mode).filter((q) => meta.answers[q.id] === undefined);
  return { step: "ask", number: step.number, total: step.total, questions: unanswered.slice(0, QUESTIONS_AT_ONCE) };
}

/** 秘密の形の文字があれば、どの答えかと形の名前だけで知らせる（値は出さない）。書く前に止める */
function refuseSecrets(texts: readonly [string, string][]): void {
  for (const [where, text] of texts) {
    const found = secretShapeIn(text);
    if (found !== null) throw new OnboardingAnswerError(`${where} に秘密の形（${found.name}）の文字がある。requirements.md に書かず、利用者に知らせて、秘密の値を除いた答えを聞き直す`);
  }
}

function sameScenario(file: RequirementsFile, scenario: ScenarioDefinition): void {
  if (file.meta.scenario !== scenario.id) throw new OnboardingAnswerError(`requirements.md のシナリオは ${file.meta.scenario}（${scenario.id} ではない）`);
  if (file.meta.state !== "asking") throw new OnboardingAnswerError(`requirements.md の状態が ${file.meta.state}。聞き取りと掘り下げは asking の間だけ足せる`);
}

function knownQuestion(scenario: ScenarioDefinition, id: string): ScenarioQuestion {
  const question = scenario.questions.find((q) => q.id === id);
  if (question === undefined) throw new OnboardingAnswerError(`問い ${id} はシナリオ ${scenario.id} に無い`);
  return question;
}

function checkOption(question: ScenarioQuestion, option: string | undefined): void {
  if (option !== undefined && !question.options.some((o) => o.id === option)) throw new OnboardingAnswerError(`選択肢 ${option} は問い ${question.id} に無い`);
}

/**
 * 答えを足す。定義の問いの答えは、そのシナリオの問いの ID でだけ受け、前の答えを置き換える。掘り下げは、定義の問いが済み、上限の前のときだけ受ける。
 * 秘密の形の文字があれば、何も足さずに投げる
 */
export function recordAnswers(file: RequirementsFile, scenario: ScenarioDefinition, mode: OnboardingMode, input: AnswersInput): RequirementsFile {
  sameScenario(file, scenario);
  if ("probe" in input) {
    const step = onboardingStepOf(scenario, file.meta, mode);
    if (step.step === "ask") throw new OnboardingAnswerError(`定義の問い ${step.question.id} がまだ。掘り下げは定義の問いが済んでから`);
    if (step.step !== "probe") throw new OnboardingAnswerError(`掘り下げは上限（${ONBOARDING_LIMITS.probes[mode]} 問）に達した。onboarding finish limit で終える`);
    refuseSecrets([["掘り下げの問い", input.probe.question], ["掘り下げの答え", input.probe.text]]);
    return { ...file, meta: { ...file.meta, probes: [...file.meta.probes, input.probe] } };
  }
  const entries = Object.entries(input.answers);
  if (entries.length === 0) throw new OnboardingAnswerError("答えが 1 つも無い");
  for (const [id, answer] of entries) checkOption(knownQuestion(scenario, id), answer.option);
  refuseSecrets(entries.map(([id, answer]) => [`問い ${id} の答え`, answer.text]));
  return { ...file, meta: { ...file.meta, answers: { ...file.meta.answers, ...input.answers } } };
}

/**
 * 掘り下げを終え、要件の案を見る状態（reviewing）にする。聞くことが無い（none）は定義の問いが済んでいるときだけ、上限（limit）は上限に達したときだけ受ける。
 * 上限か「ここまででまとめる」（user）で答えの無いまま残った問いと点は、AI が推す案で決めたもの（ai: true）として残す。そのモードの問いに答えの無いものが残れば投げる
 */
export function finishProbing(file: RequirementsFile, scenario: ScenarioDefinition, mode: OnboardingMode, end: ProbingEnd, input: FinishInput): RequirementsFile {
  sameScenario(file, scenario);
  const { decided } = finishInput.parse(input);
  const step = onboardingStepOf(scenario, file.meta, mode);
  const decidedAnswers = Object.entries(decided.answers);
  if (end === "none" && (step.step === "ask" || decidedAnswers.length > 0 || decided.probes.length > 0)) {
    throw new OnboardingAnswerError("聞くことが無い（none）で終えるのは、定義の問いが済み、AI が決める点が残っていないときだけ。残った点があれば user か limit で終える");
  }
  if (end === "limit" && step.step !== "review") throw new OnboardingAnswerError(`掘り下げは上限（${ONBOARDING_LIMITS.probes[mode]} 問）に達していない`);
  for (const [id, answer] of decidedAnswers) checkOption(knownQuestion(scenario, id), answer.option);
  refuseSecrets([...decidedAnswers.map(([id, answer]): [string, string] => [`問い ${id} の AI が決めた答え`, answer.text]), ...decided.probes.flatMap((p): [string, string][] => [["AI が決めた点の問い", p.question], ["AI が決めた点", p.text]])]);
  const answers = { ...file.meta.answers, ...Object.fromEntries(decidedAnswers.map(([id, answer]) => [id, { ...answer, ai: true }])) };
  const missing = questionsFor(scenario, mode).filter((q) => answers[q.id] === undefined);
  if (missing.length > 0) throw new OnboardingAnswerError(`答えの無い問い（${missing.map((q) => q.id).join("・")}）は、AI が推す案で決めて decided.answers に入れる`);
  const probes = [...file.meta.probes, ...decided.probes.map((p) => ({ ...p, ai: true }))];
  return { ...file, meta: { ...file.meta, state: "reviewing", answers, probes } };
}
