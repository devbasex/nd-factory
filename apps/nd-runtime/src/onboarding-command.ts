import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import type { DevelopmentRecord } from "@nd-factory/contracts/development/record";
import { type LocalizedText, ONBOARDING_LIMITS, type OnboardingLearn, onboardingLearnInput, type OnboardingMode, REQUIREMENT_IDS, type RequirementsDraft, SCENARIOS, type ScenarioDefinition, type ScenarioQuestion, textIn } from "@nd-factory/contracts/onboarding";
import { isHandedOver } from "@nd-factory/core/development/next-step";
import { ONBOARDING_ISSUE, onboardingFiles, onboardingIssueText } from "@nd-factory/core/development/onboarding-content";
import { newIdempotencyKey, parseId } from "@nd-factory/core/ids";
import { answersInput, finishInput, finishProbing, nextStep, OnboardingAnswerError, PROBING_ENDS, type ProbingEnd, recordAnswers, startRequirements } from "@nd-factory/core/onboarding-answers";
import { readRequirementsBody, RequirementsFileError } from "@nd-factory/core/requirements-body";
import { readRequirementsFile, writeRequirementsFile, type RequirementsFile } from "@nd-factory/core/requirements-file";
import { z } from "zod";
import { apiOf } from "./development-api.ts";
import { type Call as Outside, callOf, type DevelopmentDeps, nextOf as advance } from "./development-command.ts";
import { handedOf } from "./development-content.ts";
import { destinationOf, isPressed, type MachineId, projectsWithMain } from "./development-destination.ts";
import { DevelopmentError } from "./development-github.ts";
import { withHandedIssue } from "./development-issue.ts";
import { ONBOARDING_CONFIRM_NEXT } from "./development-next.ts";
import { isHandedBefore, replaceRecord } from "./development-records.ts";
import { createRepository, findRepository, type FoundRepository, LATER, repositoryStatus, useFirstRepository } from "./development-repository.ts";
import { guideModeIn } from "./guide-mode.ts";
import type { Io } from "./io.ts";
import { pcSettingsPath } from "./ndf-settings.ts";
import { readTextOrNull } from "./state.ts";

// オンボーディングの聞き取りと掘り下げを、ミッションのセッションの AI が requirements.md へ書く口（docs/nd-factory/onboarding.md の「NDF との分担」）。
// 問いの順・上限・終わり方を、AI の判断に任せず、ここの規則で守る。リポジトリから開発のセッションまでは、開発への移行と同じ記録と印で進める（development-next.ts）。定義は nd ランタイムに束ねたシナリオを使う
// （コンテナに読むだけで置く /opt/nd-session/onboarding.json と同じもの）

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

const FILE = "requirements.md";
const THEME_FILE = "theme.md";

const ONBOARDING_USAGE = `onboarding start <フォルダ> <シナリオ> | next <ファイル> | answer <ファイル> | finish <ファイル> <none|limit|user> | repository <ファイル> [<持ち主>/<名前>|later] | draft <ファイル> | learn <ファイル> | begin <ファイル> [--project <プロジェクトの ID>] [--machine <PC の ID>] の形で実行してください（--lang <言語> を付けられる。answer と finish と learn は標準入力に JSON を、draft と begin は 4 つの見出しの文を渡す）`;

/** ミッションのセッションのコンテナに置く、シナリオの定義と上限 */
export const onboardingDefinitions = (): string => `${JSON.stringify({ limits: ONBOARDING_LIMITS, scenarios: SCENARIOS }, null, 2)}\n`;

type ProjectId = NonNullable<DevelopmentRecord["project_id"]>;
/** project と machine は、同じリポジトリのプロジェクトが複数あるときと、ほかの PC で始めるときに選ぶ */
type Given = { readonly lang: string; readonly project?: ProjectId; readonly machine?: MachineId };
type Options = Given & { readonly mode: OnboardingMode };
type CommandIo = Pick<Io, "out" | "err" | "stdin" | "env" | "home">;

/** 今の進め方。コンテナへ渡った値をコマンドのたびに読むので、途中で替えると次の問いから替わる。読めなければ通常モード */
const modeOf = async ({ env, home }: CommandIo): Promise<OnboardingMode> => guideModeIn(await readTextOrNull(pcSettingsPath(env, home, "user"))) ?? "standard";

/** 知らない名前か、値の形が違えば null */
function optionOf(name: string, value: string): Partial<Given> | null {
  if (name === "--lang") return { lang: value };
  const [key, read] = name === "--project" ? ["project", parseId("prj", value)] : ["machine", parseId("mch", value)];
  return read == null ? null : { [key as string]: read };
}

function optionsOf(rest: readonly string[]): { args: string[]; options: Given } | null {
  const args: string[] = [];
  let options: Given = { lang: "ja" };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? "";
    if (["--lang", "--project", "--machine"].includes(arg)) {
      const value = rest[i + 1];
      const read = value === undefined ? null : optionOf(arg, value);
      if (read === null) return null;
      options = { ...options, ...read };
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

/** ビギナーモードで、例と「なぜ聞くか」の頭に付ける言葉 */
const BEGINNER_LEADS: Readonly<Record<"example" | "why", LocalizedText>> = { example: { ja: "例: ", en: "Example: " }, why: { ja: "気づき: ", en: "Worth noticing: " } };

/** 次に問うものを、AI が問いに使える言語の文で出す */
function nextOf(scenario: ScenarioDefinition, file: RequirementsFile, { mode, lang }: Options): unknown {
  const next = nextStep(scenario, file.meta, mode);
  const leadOf = (part: keyof typeof BEGINNER_LEADS): string => (mode === "beginner" ? textIn(BEGINNER_LEADS[part], lang) : "");
  const optionsIn = (options: ScenarioQuestion["options"]) =>
    options.map((o) => ({ id: o.id, label: textIn(o.label, lang), ...(o.example === undefined ? {} : { example: `${leadOf("example")}${textIn(o.example, lang)}` }) }));
  if (next.step === "ask") {
    const questions = next.questions.map((q) => ({
      id: q.id,
      topic: textIn(q.topic, lang),
      text: textIn(q.text[mode] ?? q.text.standard, lang),
      options: optionsIn(q.options),
    }));
    return { ...next, questions };
  }
  if (next.step === "decided") return next;
  const { undecided, ...rest } = next;
  const left = undecided === undefined ? {} : { undecided: undecided.map((q) => ({ id: q.id, topic: textIn(q.topic, lang), options: optionsIn(q.options) })) };
  if (next.step === "review") return { ...rest, ...left };
  const viewpoints = scenario.probes.map(({ id, topic, viewpoint, look_for, example }) => ({
    id,
    topic: textIn(topic, lang),
    viewpoint,
    look_for: textIn(look_for, lang),
    // ビギナーモードは、問いの文の手本と例も渡す
    ...(mode === "beginner" ? { example: { text: textIn(example.text.beginner ?? example.text.standard, lang), why: `${leadOf("why")}${textIn(example.why, lang)}`, options: optionsIn(example.options) } } : {}),
  }));
  return { ...rest, ...left, ...(mode === "beginner" ? { why_lead: leadOf("why") } : {}), viewpoints };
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

/** 前の形で requirements.md に残した、作ったものの項目 */
const formerOf = ({ repository, issue, session }: RequirementsFile["meta"]) => ({ repository: typeof repository === "object" ? repository : undefined, issue, session });

const lostRepository = (name: string): DevelopmentError => new DevelopmentError(`${name} が GitHub で見つからない（消えたか、見る権限が無い）。作り直さずに止める。利用者に確かめてもらう`);

/** 前の形の項目を、移行の記録の形にする */
async function carried({ repository, issue, session }: ReturnType<typeof formerOf>, gh: Outside["gh"]): Promise<Partial<DevelopmentRecord>> {
  const found = repository?.created === true ? await findRepository(gh, `repos/${repository.name}`) : null;
  // 始まったセッションがあれば、リポジトリはもう使わない
  if (repository?.created === true && found === null && session?.session_id === undefined) throw lostRepository(repository.name);
  return {
    ...(repository === undefined ? {} : { repository: { name: found?.name ?? repository.name, ...(found === null ? {} : { id: found.id }), made: true as const } }),
    ...(issue === undefined ? {} : { issues: [{ file: ONBOARDING_ISSUE, ...issue }] }),
    ...(session === undefined ? {} : { project_id: session.project_id, session }),
  };
}

type Opened = { readonly file: RequirementsFile; readonly scenario: ScenarioDefinition; readonly headings: ReturnType<typeof headingsOf>; readonly folder: string; readonly record: DevelopmentRecord | null };

/**
 * requirements.md と、その移行の記録を読む。記録のフォルダの名前はテーマのフォルダから決めるので、途中で止まっても同じ記録に戻る。
 * 前の形の項目があれば、記録が無いときだけ写し、requirements.md から消す
 */
async function open(path: string, { lang }: Options, { gh, store, clock }: Outside): Promise<Opened> {
  const file = await readFileOf(path);
  const scenario = scenarioOf(file.meta.scenario);
  const headings = headingsOf(scenario, lang);
  const folder = `${basename(dirname(resolve(path)))}-onboarding`;
  const former = formerOf(file.meta);
  const record = await (await store.latest()).read(folder);
  if (Object.values(former).every((value) => value === undefined)) return { file, scenario, headings, folder, record };
  const kept = record ?? (await startRecord(path, folder, await carried(former, gh), { store, clock }));
  const { repository: _repository, issue: _issue, session: _session, ...meta } = file.meta;
  const rest: RequirementsFile = { ...file, meta: file.meta.repository === LATER ? { ...meta, repository: LATER } : meta };
  await writeFile(path, writeRequirementsFile(rest, headings));
  return { file: rest, scenario, headings, folder, record: kept };
}

/** 移行の記録を作る。ほかのセッションが先に作っていれば、それを使う */
async function startRecord(path: string, folder: string, known: Partial<DevelopmentRecord>, { store, clock }: Pick<Outside, "store" | "clock">): Promise<DevelopmentRecord> {
  const theme = await readFile(join(dirname(path), THEME_FILE), "utf8").then((written) => parseId("thm", /^id:\s*(\S+)\s*$/m.exec(written)?.[1] ?? ""), () => null);
  const record: DevelopmentRecord = { key: newIdempotencyKey(clock), theme, from: "onboarding", issues: [], ...known };
  return await store.update(async (records) => {
    const existing = await records.read(folder);
    return existing === null ? { write: { folder, record }, result: record } : { write: null, result: existing };
  });
}

/** 作ってあるリポジトリの今の値。まだ無ければ null。消えていれば投げる */
async function repositoryNow(record: DevelopmentRecord | null, gh: Outside["gh"]): Promise<FoundRepository | null> {
  if (record?.repository?.id === undefined) return null;
  const found = await findRepository(gh, `repositories/${record.repository.id}`);
  if (found === null) throw lostRepository(record.repository.name);
  return found;
}

const contentOf = (body: RequirementsFile["body"], headings: Opened["headings"]) => handedOf(onboardingFiles(onboardingIssueText(body, headings)));

/** ほかの移行の記録が、このリポジトリを使っているか。読めない記録があれば、使っているものとして扱う */
async function isUsedElsewhere(folder: string, id: number, store: Outside["store"]): Promise<boolean> {
  const records = await store.latest();
  for (const other of await records.folders()) if (other !== folder && (await records.read(other).then((record) => record?.repository?.id === id, () => true))) return true;
  return false;
}

/** リポジトリの今の状態か、作った結果を出す。値が無ければ読むだけで、ビギナーモードだけは、セットアップで作ったリポジトリがあればそれに決める。later は、まだ作り始めていないときだけ残す */
async function repositoryOf(path: string, value: string | undefined, options: Options, outside: Outside): Promise<void> {
  const { io, gh, store, secrets, doFetch } = outside;
  const { file, scenario, headings, folder, record } = await open(path, options, outside);
  const asked = record?.repository;
  if (value === LATER && asked === undefined) {
    await writeFile(path, writeRequirementsFile({ ...file, meta: { ...file.meta, repository: LATER } }, headings));
    io.out(JSON.stringify({ state: LATER }));
    return;
  }
  let current = record;
  const save = async (repository: DevelopmentRecord["repository"]): Promise<void> => {
    const before = current ?? (await startRecord(path, folder, {}, outside));
    const next = { ...before, repository };
    await replaceRecord(store, { folder, record: before }, next);
    current = next;
  };
  if (value === undefined || value === LATER) {
    const isOpen = asked === undefined && file.meta.state === "asking" && file.meta.repository !== LATER;
    const first = isOpen && options.mode === "beginner" ? await useFirstRepository(gh, async (id) => await isUsedElsewhere(folder, id, store), save) : null;
    if (first !== null) {
      io.out(JSON.stringify(first));
      return;
    }
    io.out(JSON.stringify(await repositoryStatus(asked, file.meta.repository === LATER, scenario, gh)));
    return;
  }
  // 要件の案を出した後に初めて作るのは、作り始めることなので、本人が「作り始める」を押すまで作らない
  if (file.meta.state !== "asking" && asked === undefined && !(await isPressed(await apiOf(secrets, doFetch), contentOf(file.body, headings), null)))
    throw new DevelopmentError(`「作り始める」がまだ押されていない。${ONBOARDING_CONFIRM_NEXT}`);
  current ??= await startRecord(path, folder, {}, outside);
  io.out(JSON.stringify(await createRepository(asked, value, gh, save)));
}

/** 標準入力の 4 つの見出しの文。空なら、ファイルにある今の文 */
async function bodyIn(file: RequirementsFile, io: CommandIo): Promise<RequirementsFile["body"]> {
  const given = await text(io.stdin);
  return given.trim() === "" ? file.body : readRequirementsBody(given);
}

/** 「おまかせ」か、聞かずに AI が決めたこと。本人が選んだ答えは入れない */
function aiDecidedOf(scenario: ScenarioDefinition, { answers, probes }: RequirementsFile["meta"], lang: string): string[] {
  const asked = scenario.questions.flatMap((q) => (answers[q.id]?.ai === true ? [`${textIn(q.topic, lang)}: ${answers[q.id]?.text}`] : []));
  return [...asked, ...probes.filter((p) => p.ai).map((p) => `${p.question}: ${p.text}`)];
}

/** 「作り始める」の印を付ける渡す先と、リポジトリの名前。まだ決まっていない所は null */
async function draftDestination(record: DevelopmentRecord | null, chosen: ProjectId | undefined, { gh, secrets, doFetch }: Outside): Promise<Required<Pick<RequirementsDraft, "repository" | "destination">>> {
  const repository = await repositoryNow(record, gh);
  if (repository === null) return { repository: null, destination: null };
  const api = await apiOf(secrets, doFetch);
  const wanted = chosen ?? record?.project_id;
  const found = (await projectsWithMain(api, repository.name)).filter(({ project_id }) => wanted === undefined || project_id === wanted);
  // 複数あって選んでいなければ、まだ決まっていない
  const now = found.length === 1 ? await destinationOf(api, found[0]!.project_id, repository.name) : null;
  return { repository: repository.name, destination: { repository_id: repository.id, visibility: repository.visibility, project: now === null ? null : { project_id: now.project.project_id, team_id: now.team.team_id } } };
}

/** 会話のページがカードにする、要件の案の 1 行の JSON を出す */
async function showDraft({ file: { meta, body }, scenario, headings, record }: Opened, options: Options, outside: Outside): Promise<void> {
  const draft: RequirementsDraft = {
    card: "onboarding_requirements",
    headings,
    body: { ...body, first: [...body.first], later: [...body.later] },
    ai_decided: aiDecidedOf(scenario, meta, options.lang),
    ...(await draftDestination(record, options.project, outside)),
  };
  outside.io.out(JSON.stringify(draft));
}

/** 要件の案を書き、カードにして出す */
async function draftOf(path: string, options: Options, io: CommandIo, outsideOf: () => Promise<Outside>): Promise<void> {
  const { meta } = await readFileOf(path);
  if (meta.state !== "reviewing") throw new OnboardingAnswerError(`requirements.md の状態が ${meta.state}。要件の案は、onboarding finish の後、作り始める前だけ出せる`);
  const outside = await outsideOf();
  const opened = await open(path, options, outside);
  const file = { ...opened.file, body: await bodyIn(opened.file, io) };
  await writeFile(path, writeRequirementsFile(file, opened.headings));
  await showDraft({ ...opened, file }, options, outside);
}

/** 要件の案を見ている間に 1 つだけ出す学ぶ問いを、会話のページがカードにする 1 行の JSON で出す */
async function learnOf(path: string, { mode }: Options, io: CommandIo): Promise<void> {
  const { meta } = await readFileOf(path);
  if (mode !== "beginner") throw new OnboardingAnswerError("学ぶ問いは、ビギナーモードでだけ出す。出さずに進める");
  if (meta.state !== "reviewing") throw new OnboardingAnswerError(`requirements.md の状態が ${meta.state}。学ぶ問いは、要件の案を出した後、作り始める前だけ出せる`);
  const learn: OnboardingLearn = { card: "onboarding_learn", ...(await jsonIn(onboardingLearnInput, io)) };
  io.out(JSON.stringify(learn));
}

/**
 * 本人が「作り始める」を押した要件で、開発のセッションの開始まで進める。人の操作を待つ所で止まり、もう一度実行すると続きから進む。
 * 押した印が無ければ、外へは何も作らずに、カードを出し直す
 */
async function beginOf(path: string, options: Options, io: CommandIo, outsideOf: () => Promise<Outside>): Promise<void> {
  const { meta } = await readFileOf(path);
  if (meta.state === "asking") throw new OnboardingAnswerError("聞き取りと掘り下げがまだ済んでいない。onboarding finish で終えてから作り始める");
  const themePath = join(dirname(path), THEME_FILE);
  await readFile(themePath, "utf8").catch((error: unknown) => {
    throw new OnboardingAnswerError(`${themePath} を読めない。Issue の URL を残す所なので、theme.md を書いてから、もう一度実行する`, { cause: error });
  });
  const outside = await outsideOf();
  const { gh, store, clock, secrets, doFetch } = outside;
  const opened = await open(path, options, outside);
  const { folder, headings } = opened;
  const record = opened.record ?? (await startRecord(path, folder, {}, outside));
  let { file } = opened;
  if (!isHandedOver(record)) {
    const body = await bodyIn(file, io);
    if (body.what === "" || body.first.length === 0) throw new OnboardingAnswerError("「作るもの」か、最初に作る範囲が空。利用者に聞いてから作り始める");
    file = { ...file, body };
    await writeFile(path, writeRequirementsFile(file, headings));
    const content = contentOf(body, headings);
    if (!isHandedBefore(record) && !(await isPressed(await apiOf(secrets, doFetch), content, await repositoryNow(record, gh)))) {
      io.out(JSON.stringify({ step: "confirm", by: "person", state: "unconfirmed", next: ONBOARDING_CONFIRM_NEXT }));
      await showDraft({ ...opened, file, record }, options, outside);
      return;
    }
    // 外へ書くのは、ndf-home の既定のブランチにあるこの文だけにする
    const written = handedOf(await (await store.latest()).files(folder));
    if (written.digest !== content.digest) await replaceRecord(store, { folder, record }, record, { [ONBOARDING_ISSUE]: onboardingIssueText(body, headings) });
  }
  const recorded = async (): Promise<DevelopmentRecord | null> => await (await store.latest()).read(folder);
  let stopped: Awaited<ReturnType<typeof advance>>;
  try {
    stopped = await advance(folder, { project: options.project, machine: options.machine }, outside);
  } finally {
    // 後の段で止まっても、できた Issue は残す
    const url = (await recorded())?.issues.find((issue) => issue.file === ONBOARDING_ISSUE)?.url;
    if (url !== undefined) {
      await writeFile(themePath, withHandedIssue(await readFile(themePath, "utf8"), url, clock.iso().slice(0, 10)));
      await writeFile(path, writeRequirementsFile({ ...file, meta: { ...file.meta, state: "decided" } }, headings));
    }
  }
  if (stopped === "confirm") await showDraft({ ...opened, file, record: await recorded() }, options, outside);
}

async function startOf(folder: string, id: string, options: Options, io: CommandIo): Promise<void> {
  const scenario = scenarioOf(id);
  const path = join(folder, FILE);
  const exists = await readFile(path, "utf8").then(() => true, () => false);
  if (exists) throw new OnboardingAnswerError(`${path} はもうある。onboarding next ${path} で続きを聞く`);
  await save(path, startRequirements(scenario), scenario, options, io);
}

async function nextIn(path: string, options: Options, io: CommandIo): Promise<void> {
  const file = await readFileOf(path);
  io.out(JSON.stringify(nextOf(scenarioOf(file.meta.scenario), file, options)));
}

async function answerOf(path: string, options: Options, io: CommandIo): Promise<void> {
  const file = await readFileOf(path);
  const scenario = scenarioOf(file.meta.scenario);
  await save(path, recordAnswers(file, scenario, options.mode, await jsonIn(answersInput, io)), scenario, options, io);
}

async function finishOf(path: string, end: ProbingEnd, options: Options, io: CommandIo): Promise<void> {
  const file = await readFileOf(path);
  const scenario = scenarioOf(file.meta.scenario);
  await save(path, finishProbing(file, scenario, options.mode, end, await jsonIn(finishInput, io)), scenario, options, io);
}

/** outside は、外へ頼むコマンドだけが呼ぶ */
type Call = { readonly options: Options; readonly io: CommandIo; readonly outside: () => Promise<Outside> };
/** 下位のコマンド。counts は受ける引数の数。run は、数のほかの形が違えば、何もせずに null を返す */
type Subcommand = { readonly counts: readonly number[]; readonly run: (args: readonly [target: string, ...rest: string[]], call: Call) => Promise<void> | null };

const SUBCOMMANDS: ReadonlyMap<string, Subcommand> = new Map<string, Subcommand>([
  ["start", { counts: [2], run: ([folder, scenario = ""], { options, io }) => startOf(folder, scenario, options, io) }],
  ["next", { counts: [1], run: ([path], { options, io }) => nextIn(path, options, io) }],
  ["answer", { counts: [1], run: ([path], { options, io }) => answerOf(path, options, io) }],
  [
    "finish",
    {
      counts: [2],
      run: ([path, extra], { options, io }) => {
        const end = PROBING_ENDS.find((e) => e === extra);
        return end === undefined ? null : finishOf(path, end, options, io);
      },
    },
  ],
  ["repository", { counts: [1, 2], run: async ([path, value], { options, outside }) => await repositoryOf(path, value, options, await outside()) }],
  ["draft", { counts: [1], run: ([path], { options, io, outside }) => draftOf(path, options, io, outside) }],
  ["learn", { counts: [1], run: ([path], { options, io }) => learnOf(path, options, io) }],
  ["begin", { counts: [1], run: ([path], { options, io, outside }) => beginOf(path, options, io, outside) }],
]);

async function run(command: string, [target, ...rest]: readonly string[], call: Call): Promise<number> {
  const subcommand = SUBCOMMANDS.get(command);
  if (subcommand === undefined || target === undefined || !subcommand.counts.includes(1 + rest.length)) return usage(call.io);
  const running = subcommand.run([target, ...rest], call);
  if (running === null) return usage(call.io);
  await running;
  return 0;
}

function usage(io: CommandIo): number {
  io.err(ONBOARDING_USAGE);
  return EXIT_USAGE;
}

/** `onboarding` のコマンド。規則に外れた答えは書かず、理由を出して 1 で終わる */
export async function onboardingCommand(rest: readonly string[], io: CommandIo, deps: DevelopmentDeps = {}): Promise<number> {
  const parsed = optionsOf(rest.slice(1));
  const command = rest[0];
  if (parsed === null || command === undefined) return usage(io);
  try {
    return await run(command, parsed.args, { options: { ...parsed.options, mode: await modeOf(io) }, io, outside: async () => await callOf(io, deps) });
  } catch (error) {
    if (error instanceof OnboardingAnswerError || error instanceof DevelopmentError || error instanceof RequirementsFileError) {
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
