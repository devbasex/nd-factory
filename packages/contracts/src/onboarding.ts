import { z } from "zod";
import limitsData from "../data/onboarding-limits.json" with { type: "json" };
import browserGame from "../data/scenarios/browser-game.json" with { type: "json" };
import free from "../data/scenarios/free.json" with { type: "json" };
import phoneGame from "../data/scenarios/phone-game.json" with { type: "json" };
import { askedIssue, startedSession } from "./development/record.ts";
import { idOf } from "./ids.ts";
import { githubRepositoryId, githubVisibility } from "./rows/local/github-requests.ts";
import { githubRepo } from "./values.ts";

// オンボーディングのシナリオの定義と、途中の状態（requirements.md の先頭の YAML）の形（docs/nd-factory/onboarding.md の
// 「シナリオの定義」と「途中の状態を残す」）。1 つのシナリオが data/scenarios/ の 1 つの JSON のファイルである

export class ScenarioError extends Error {
  override name = "ScenarioError";
}

/** 聞き取りのモード。問いの文の鍵でもある */
export const ONBOARDING_MODES = ["standard", "beginner"] as const;
export type OnboardingMode = (typeof ONBOARDING_MODES)[number];

/** 要件の 4 つの見出しの ID。どのシナリオでも変えず、見出しの文だけをシナリオが決める */
export const REQUIREMENT_IDS = ["what", "usage", "first", "later"] as const;
export type RequirementId = (typeof REQUIREMENT_IDS)[number];

/** 掘り下げの観点 */
export const PROBE_VIEWPOINTS = ["gap", "conflict", "size", "failure", "quality", "operation", "security"] as const;

/** 途中の状態。聞き取り・要件の案を見ている・作り始めた */
export const REQUIREMENTS_STATES = ["asking", "reviewing", "decided"] as const;

const perMode = z.strictObject({ standard: z.int().min(1), beginner: z.int().min(1) });

/**
 * どのシナリオでも同じ数。問いの上限・掘り下げの上限・選択肢の数・最初に作る範囲の目安（件）。
 * 値は data/onboarding-limits.json の 1 か所だけが持ち、モックも同じファイルを読む
 */
export const ONBOARDING_LIMITS = z
  .strictObject({ questions: perMode, probes: perMode, options: z.strictObject({ min: z.int().min(1), max: z.int().min(1) }), first_scope: z.int().min(1) })
  .parse(limitsData);

const slug = z.string().regex(/^[a-z][a-z0-9-]*$/);

/** 言語のコード（ja・en・pt-BR など）を鍵に持つ文。言語を足すときにコードを変えない（Value 5） */
export type LocalizedText = Readonly<Record<string, string>>;

/** 言語 lang の文。無ければ日本語、それも無ければ最初の言語の文（定義の文は 1 つ以上の言語を持つ） */
export const textIn = (text: LocalizedText, lang: string): string => text[lang] ?? text["ja"] ?? Object.values(text)[0] ?? "";

const localized = z.record(z.string().regex(/^[a-z]{2,3}(?:-[A-Z]{2})?$/), z.string().min(1)).refine((text) => Object.keys(text).length > 0, { message: "言語の文が 1 つも無い" });

/** モードごとの問いの文。beginner が無い問いは、ビギナーモードでは聞かない */
const modeText = z.strictObject({ standard: localized, beginner: localized.optional() });

const options = z
  .array(z.strictObject({ id: slug, label: localized, example: localized.optional() }))
  .min(ONBOARDING_LIMITS.options.min)
  .max(ONBOARDING_LIMITS.options.max)
  .refine((list) => unique(list.map((o) => o.id)), { message: "選択肢の ID が重なる" });

const question = z.strictObject({ id: slug, topic: localized, fills: z.enum(REQUIREMENT_IDS), text: modeText, options });

const probe = z.strictObject({
  id: slug,
  topic: localized,
  viewpoint: z.enum(PROBE_VIEWPOINTS),
  look_for: localized,
  example: z.strictObject({ text: modeText, why: localized, options }),
});

const requirement = z.strictObject({ id: z.enum(REQUIREMENT_IDS), heading: localized });

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

/** シナリオの定義の形と、設計書の「定義の決まり」 */
export const scenarioDefinition = z
  .strictObject({
    id: slug,
    version: z.int().min(1),
    name: localized,
    summary: localized,
    repository: z.strictObject({ name: slug }),
    questions: z.array(question).min(1).max(ONBOARDING_LIMITS.questions.standard),
    probes: z.array(probe).min(1),
    requirements: z.array(requirement),
  })
  .superRefine((s, ctx) => {
    const easy = s.questions.filter((q) => q.text.beginner !== undefined).length;
    if (easy === 0 || easy > ONBOARDING_LIMITS.questions.beginner) {
      ctx.addIssue({ code: "custom", path: ["questions"], message: `ビギナーモードの問いは 1〜${ONBOARDING_LIMITS.questions.beginner} 問` });
    }
    if (s.requirements.map((r) => r.id).join() !== REQUIREMENT_IDS.join()) {
      ctx.addIssue({ code: "custom", path: ["requirements"], message: `requirements の id は ${REQUIREMENT_IDS.join("・")} の順の 4 つ` });
    }
    if (!s.probes.some((p) => p.viewpoint === "size")) {
      ctx.addIssue({ code: "custom", path: ["probes"], message: "作れる大きさ（viewpoint: size）を見る掘り下げが無い" });
    }
    if (!unique(s.questions.map((q) => q.id))) ctx.addIssue({ code: "custom", path: ["questions"], message: "問いの ID が重なる" });
    if (!unique(s.probes.map((p) => p.id))) ctx.addIssue({ code: "custom", path: ["probes"], message: "掘り下げの ID が重なる" });
  });
export type ScenarioDefinition = z.infer<typeof scenarioDefinition>;
export type ScenarioQuestion = ScenarioDefinition["questions"][number];

/** 定義のファイルの中身を読む。ファイルの名前（拡張子を除く）は ID と同じでなければならない */
export function readScenario(name: string, raw: unknown): ScenarioDefinition {
  const result = scenarioDefinition.safeParse(raw);
  if (!result.success) throw new ScenarioError(`シナリオ ${name} の形が違う: ${z.prettifyError(result.error)}`);
  if (result.data.id !== name) throw new ScenarioError(`シナリオ ${name} の id が ${result.data.id}（ファイルの名前と同じにする）`);
  return result.data;
}

/** 開始のページに並べる順のシナリオ。ファイルを足したら、ここにも足す（足し忘れはテストが落とす） */
export const SCENARIOS: readonly ScenarioDefinition[] = [
  readScenario("browser-game", browserGame),
  readScenario("phone-game", phoneGame),
  readScenario("free", free),
];

/** requirements.md の 1 つの問いの答え。ai は「おまかせ」か、聞かずに AI が決めた印 */
const answer = z.strictObject({ text: z.string().min(1), option: slug.optional(), ai: z.boolean() });

/** 掘り下げの問いと答え。問いは AI が作るので、文も残す */
const probeAnswer = z.strictObject({ viewpoint: z.enum(PROBE_VIEWPOINTS), question: z.string().min(1), text: z.string().min(1), ai: z.boolean() });

/** later は「あとで作る」。object は、作ったものを移行の記録（development/record.ts）でなくここに残していた前の形で、続きを始めたときに写して消す */
const repository = z.union([z.literal("later"), z.strictObject({ name: githubRepo, created: z.boolean() })]);

/**
 * requirements.md の先頭の YAML。シナリオの ID と始めた版・問いの ID ごとの答え・掘り下げ・状態。
 * どこまで進んだかは持たず、答えの無い最初の問いで決める（Value 10）
 */
export const requirementsMeta = z.strictObject({
  scenario: slug,
  version: z.int().min(1),
  state: z.enum(REQUIREMENTS_STATES),
  answers: z.record(slug, answer),
  probes: z.array(probeAnswer),
  repository: repository.optional(),
  // 前の形の Issue とセッション。repository の object と同じく、写して消す
  issue: askedIssue.optional(),
  session: startedSession.optional(),
});
export type RequirementsMeta = z.infer<typeof requirementsMeta>;

/** requirements.md の本文の 4 つの見出しの中身。最初に作る範囲と後で足すものは 1 行に 1 つ */
export type RequirementsBody = { what: string; usage: string; first: readonly string[]; later: readonly string[] };

/**
 * 要件の案。nd ランタイムの onboarding draft が 1 行の JSON で出し、会話のページがツールの結果から読んで、直せるカードにする。
 * ai_decided は、本人が選んだものと分けて出す「AI が決めたこと」。repository は、まだ作っていなければ null。
 * destination は、「作り始める」の印を付ける渡す先で、リポジトリがまだ無ければ null、プロジェクトがまだ無ければ project だけが null。前の nd ランタイムが出した案には無い
 */
export const requirementsDraft = z.object({
  card: z.literal("onboarding_requirements"),
  headings: z.record(z.enum(REQUIREMENT_IDS), z.string().min(1)),
  body: z.object({ what: z.string(), usage: z.string(), first: z.array(z.string()), later: z.array(z.string()) }),
  ai_decided: z.array(z.string()),
  repository: githubRepo.nullable(),
  destination: z.object({ repository_id: githubRepositoryId, visibility: githubVisibility, project: z.object({ project_id: idOf("prj"), team_id: idOf("team") }).nullable() }).nullable().optional(),
});
export type RequirementsDraft = z.infer<typeof requirementsDraft>;

/**
 * 要件の案が出た所で 1 つだけ出す、学ぶ問い（docs/nd-factory/beginner-mode.md の「オンボーディング」）。nd ランタイムの onboarding learn が 1 行の JSON で出し、会話のページが学ぶ問いのカードにする。
 * NDF の学ぶ問いは Issue の番号が要り、Issue がまだ無いこの段では使えない。観点は「要件の整理」で主に出す、機能の抜け漏れに決まっている
 */
const filled = z.string().regex(/\S/);
export const onboardingLearnInput = z.strictObject({
  question: filled,
  options: z
    .array(z.strictObject({ label: filled, changes: filled, reason: filled }))
    .min(2)
    .max(3),
});
export const onboardingLearn = onboardingLearnInput.extend({ card: z.literal("onboarding_learn") });
export type OnboardingLearn = z.infer<typeof onboardingLearn>;

/** どこまで進んだか。ask は次に問う定義の問い（number は 1 から）、probe は掘り下げの残り、review は要件の案 */
export type OnboardingStep =
  | { step: "ask"; question: ScenarioQuestion; number: number; total: number }
  | { step: "probe"; asked: number; limit: number }
  | { step: "review" }
  | { step: "decided" };

/** そのモードで問う定義の問い（書いた順） */
export const questionsFor = (scenario: ScenarioDefinition, mode: OnboardingMode): readonly ScenarioQuestion[] =>
  scenario.questions.filter((q) => q.text[mode] !== undefined);

/**
 * 答えの無い最初の問いから、どこまで進んだかを決める。答えは問いの ID で引くので、定義の版が変わっても、
 * 始めた版の答えは残り、無い問いだけを聞く。モードを途中で替えても答えは残る
 */
export function onboardingStepOf(scenario: ScenarioDefinition, meta: RequirementsMeta, mode: OnboardingMode): OnboardingStep {
  if (meta.state === "decided") return { step: "decided" };
  if (meta.state === "reviewing") return { step: "review" };
  const asked = questionsFor(scenario, mode);
  const at = asked.findIndex((q) => meta.answers[q.id] === undefined);
  const next = asked[at];
  if (next !== undefined) return { step: "ask", question: next, number: at + 1, total: asked.length };
  const limit = ONBOARDING_LIMITS.probes[mode];
  return meta.probes.length < limit ? { step: "probe", asked: meta.probes.length, limit } : { step: "review" };
}
