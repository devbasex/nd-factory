import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { ONBOARDING_LIMITS, ONBOARDING_MODES, type OnboardingMode, REQUIREMENT_IDS, SCENARIOS, type ScenarioDefinition, textIn } from "@nd-factory/contracts/onboarding";
import { answersInput, finishInput, finishProbing, nextStep, OnboardingAnswerError, PROBING_ENDS, type ProbingEnd, recordAnswers, startRequirements } from "@nd-factory/core/onboarding-answers";
import { readRequirementsFile, RequirementsFileError, writeRequirementsFile, type RequirementsFile } from "@nd-factory/core/requirements-file";
import { z } from "zod";
import { type CommandRunner, createCommandRunner } from "./command.ts";
import type { Io } from "./io.ts";
import { createRepository, LATER, repositoryStatus } from "./onboarding-repository.ts";

// オンボーディングの聞き取りと掘り下げを、ミッションのセッションの AI が requirements.md へ書く口（docs/nd-factory/onboarding.md の「NDF との分担」）。
// 問いの順・上限・終わり方・秘密の形の文字を書かないことを、AI の判断に任せず、ここの規則で守る。定義は nd ランタイムに束ねたシナリオを使う
// （コンテナに読むだけで置く /opt/nd-session/onboarding.json と同じもの）

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

const FILE = "requirements.md";

const ONBOARDING_USAGE = `onboarding start <フォルダ> <シナリオ> | next <ファイル> | answer <ファイル> | finish <ファイル> <none|limit|user> | repository <ファイル> [<持ち主>/<名前>|later] の形で実行してください（--mode standard|beginner・--lang <言語> を付けられる。answer と finish は標準入力に JSON を渡す）`;

/** ミッションのセッションのコンテナに置く、シナリオの定義と上限 */
export const onboardingDefinitions = (): string => `${JSON.stringify({ limits: ONBOARDING_LIMITS, scenarios: SCENARIOS }, null, 2)}\n`;

type Options = { mode: OnboardingMode; lang: string };
type CommandIo = Pick<Io, "out" | "err" | "stdin">;

function optionsOf(rest: readonly string[]): { args: string[]; options: Options } | null {
  const args: string[] = [];
  const options: Options = { mode: "standard", lang: "ja" };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? "";
    if (arg === "--mode" || arg === "--lang") {
      const value = rest[i + 1];
      if (value === undefined) return null;
      if (arg === "--mode") {
        const mode = ONBOARDING_MODES.find((m) => m === value);
        if (mode === undefined) return null;
        options.mode = mode;
      } else options.lang = value;
      i += 1;
    } else args.push(arg);
  }
  return { args, options };
}

const scenarioOf = (id: string): ScenarioDefinition => {
  const found = SCENARIOS.find((s) => s.id === id);
  if (found === undefined) throw new OnboardingAnswerError(`シナリオ ${id} は無い（${SCENARIOS.map((s) => s.id).join("・")}）`);
  return found;
};

const headingsOf = (scenario: ScenarioDefinition, lang: string) =>
  Object.fromEntries(REQUIREMENT_IDS.map((id) => [id, textIn(scenario.requirements.find((r) => r.id === id)?.heading ?? {}, lang)])) as Record<(typeof REQUIREMENT_IDS)[number], string>;

const readFileOf = async (path: string): Promise<RequirementsFile> => readRequirementsFile(await readFile(path, "utf8"));

async function save(path: string, file: RequirementsFile, scenario: ScenarioDefinition, options: Options, io: CommandIo): Promise<void> {
  await writeFile(path, writeRequirementsFile(file, headingsOf(scenario, options.lang)));
  io.out(JSON.stringify(nextOf(scenario, file, options)));
}

/** 次に問うものを、AI が問いに使える言語の文で出す */
function nextOf(scenario: ScenarioDefinition, file: RequirementsFile, { mode, lang }: Options): unknown {
  const next = nextStep(scenario, file.meta, mode);
  if (next.step === "ask") {
    const questions = next.questions.map((q) => ({
      id: q.id,
      topic: textIn(q.topic, lang),
      text: textIn(q.text[mode] ?? q.text.standard, lang),
      options: q.options.map((o) => ({ id: o.id, label: textIn(o.label, lang), ...(o.example === undefined ? {} : { example: textIn(o.example, lang) }) })),
    }));
    return { ...next, questions };
  }
  if (next.step === "probe") {
    const viewpoints = scenario.probes.map((p) => ({ id: p.id, topic: textIn(p.topic, lang), viewpoint: p.viewpoint, look_for: textIn(p.look_for, lang) }));
    return { ...next, viewpoints };
  }
  return next;
}

async function jsonIn<T>(schema: z.ZodType<T>, io: CommandIo): Promise<T> {
  let raw: unknown;
  try {
    raw = JSON.parse(await text(io.stdin));
  } catch {
    throw new OnboardingAnswerError("標準入力が JSON でない");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new OnboardingAnswerError(`標準入力の形が違う: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** リポジトリの今の状態か、作った結果を出す。値が無ければ読むだけ。later は、まだ作り始めていないときだけ残す */
async function repositoryOf(path: string, value: string | undefined, options: Options, io: CommandIo, gh: CommandRunner): Promise<void> {
  const file = await readFileOf(path);
  const scenario = scenarioOf(file.meta.scenario);
  const { repository: current } = file.meta;
  const saveRepository = async (repository: NonNullable<typeof current>): Promise<void> =>
    await writeFile(path, writeRequirementsFile({ ...file, meta: { ...file.meta, repository } }, headingsOf(scenario, options.lang)));
  if (value === LATER) {
    if (typeof current !== "object") await saveRepository(LATER);
    io.out(JSON.stringify(typeof current === "object" ? await repositoryStatus(current, scenario, gh) : { state: LATER }));
    return;
  }
  io.out(JSON.stringify(value === undefined ? await repositoryStatus(current, scenario, gh) : await createRepository(current, value, gh, saveRepository)));
}

async function run(command: string, args: readonly string[], options: Options, io: CommandIo, gh: CommandRunner): Promise<number> {
  const [target, extra] = args;
  if (command === "start" && target !== undefined && extra !== undefined && args.length === 2) {
    const scenario = scenarioOf(extra);
    const path = join(target, FILE);
    const exists = await readFile(path, "utf8").then(() => true, () => false);
    if (exists) throw new OnboardingAnswerError(`${path} はもうある。onboarding next ${path} で続きを聞く`);
    await save(path, startRequirements(scenario), scenario, options, io);
    return 0;
  }
  if (target === undefined) return usage(io);
  if (command === "next" && args.length === 1) {
    const file = await readFileOf(target);
    io.out(JSON.stringify(nextOf(scenarioOf(file.meta.scenario), file, options)));
    return 0;
  }
  if (command === "answer" && args.length === 1) {
    const file = await readFileOf(target);
    const scenario = scenarioOf(file.meta.scenario);
    await save(target, recordAnswers(file, scenario, options.mode, await jsonIn(answersInput, io)), scenario, options, io);
    return 0;
  }
  if (command === "repository" && args.length <= 2) {
    await repositoryOf(target, extra, options, io, gh);
    return 0;
  }
  const end = PROBING_ENDS.find((e): e is ProbingEnd => e === extra);
  if (command === "finish" && end !== undefined && args.length === 2) {
    const file = await readFileOf(target);
    const scenario = scenarioOf(file.meta.scenario);
    await save(target, finishProbing(file, scenario, options.mode, end, await jsonIn(finishInput, io)), scenario, options, io);
    return 0;
  }
  return usage(io);
}

function usage(io: CommandIo): number {
  io.err(ONBOARDING_USAGE);
  return EXIT_USAGE;
}

/** `onboarding` のコマンド。規則に外れた答えは書かず、理由を出して 1 で終わる */
export async function onboardingCommand(rest: readonly string[], io: CommandIo, gh: CommandRunner = createCommandRunner("gh")): Promise<number> {
  const parsed = optionsOf(rest.slice(1));
  const command = rest[0];
  if (parsed === null || command === undefined) return usage(io);
  try {
    return await run(command, parsed.args, parsed.options, io, gh);
  } catch (error) {
    if (error instanceof OnboardingAnswerError || error instanceof RequirementsFileError) {
      io.err(error.message);
      return EXIT_FAILURE;
    }
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      io.err(`${parsed.args[0] ?? ""} を読めない`);
      return EXIT_FAILURE;
    }
    throw error;
  }
}
