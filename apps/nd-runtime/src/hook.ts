import { mkdir, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { idOf } from "@nd-factory/contracts/ids";
import { RELAY_PROMPT_MARK } from "@nd-factory/contracts/relay-prompt";
import { containerId, WRAPPER_ID_PATTERN } from "@nd-factory/contracts/rows/local";
import { createClock } from "@nd-factory/core/clock";
import { z } from "zod";
import { DEV_CONTAINER_ID_FILE, DEV_RELAY_DIR, PROJECTS_LINKS, RELAY_ROOT } from "./collect.ts";
import { type CommandRunner, createCommandRunner } from "./command.ts";
import { guideModeIn, guideModeNews } from "./guide-mode.ts";
import { anyRuntimeHook, currentSettingsPath, hookCalling, prepareHook, QUESTION_TOOL, removeHook, runtimeCall } from "./hook-settings.ts";
import { RUNTIME_FILE, sha256OfFile, sha256OfFileOrNull, stableNodePath } from "./install.ts";
import type { Io } from "./io.ts";
import { pcSettingsPath } from "./ndf-settings.ts";
import { closeSessionMessages, endWork, startWork, takeMessage, waitForInterrupt, waitForMessage } from "./messages.ts";
import { closeQuestion, closeSessionQuestions, exists, waitForAnswer } from "./questions.ts";
import { processStart, type SessionProcess } from "./processes.ts";
import { AWAITING_FILE, continueChain, isRelayPrompt, relayRole, sessionRelayed, underOrganizerRelay } from "./relay-chain.ts";
import { mentionContext, readSessionNumbers, SESSION_NUMBERS_FILE, startContext } from "./session-numbers.ts";
import { noteHandoffs } from "./session-handoffs.ts";
import { inDevelopmentSession, inMissionSession, parseToldProject, projectNewsSince, readProjectPatrols, readSessionProject, SESSION_PROJECT_FILE } from "./session-project.ts";
import { languageContext, readSessionLanguage, SESSION_LANGUAGE_FILE } from "./session-language.ts";
import { backgroundPath, guideToldPath, isSkipped, numbersOwedPath, parseSessionFile, projectToldPath, readBackground, statusPath, thresholdsPath, workingPath } from "./sessions.ts";
import { isErrno, readTextOrNull, stateDir, writeFileAtomic } from "./state.ts";
import { settingsHookOutput, type ToolHookInput, toolHookInput } from "./settings-hooks.ts";
import { hasSessionSettings, SESSION_FEATURES_FILE } from "./session-features.ts";
import { sha256Hex } from "./tail.ts";

// Claude Code の hook から呼ばれ、送る会話をセッションファイルで nd ランタイムへ知らせる部分（SessionStart・SessionEnd）と、
// 問いにフロントの答えを渡す部分（PermissionRequest・PostToolUse。questions.ts）と、会話にフロントの文を渡す部分（裏で待つ `hook wait` と
// UserPromptSubmit と、応答の途中の PostToolBatch。messages.ts）と、会話に短いセッション ID とプロジェクトの設定の写しを伝える部分（session-numbers.ts・session-project.ts）と、
// 設定の口を知らせ、秘密の値を書くのを止める部分（PreToolUse・PostToolUseFailure。settings-hooks.ts）と、
// 引継ぎ文書を共有ディレクトリへ写す部分（session-handoffs.ts）と、その hook を利用者の settings.json に入れる・外すコマンド（hook-settings.ts）。会話ログは開かない。
// 働くのはコンテナの中だけで、PC のシェルで始めた会話からは、何も書かず待たずに終わる

/** この環境変数が空でなければ、その Claude Code の会話を送らない（セッションファイルに `relay: false` を書く） */
export const NO_RELAY_ENV = "ND_RUNTIME_NO_RELAY";
/** Claude Code が hook に渡す、起動のしかたの環境変数。端末で対話する会話だけがこの値になる */
const ENTRYPOINT_ENV = "CLAUDE_CODE_ENTRYPOINT";
const INTERACTIVE_ENTRYPOINT = "cli";
/** Claude Code が hook に渡す、自分のプロセスの番号 */
const PID_ENV = "CLAUDE_PID";

const sessionId = z.string().regex(WRAPPER_ID_PATTERN);
const hookInputSchema = z.union([
  z.object({
    session_id: sessionId,
    transcript_path: z.string().min(1),
    hook_event_name: z.enum(["SessionStart", "SessionEnd"]),
    source: z.string().optional(),
    cwd: z.string().optional(),
  }),
  z.object({
    session_id: sessionId,
    hook_event_name: z.enum(["PermissionRequest", "PostToolUse"]),
    tool_name: z.literal(QUESTION_TOOL),
    tool_input: z.record(z.string(), z.unknown()),
    tool_response: z.unknown().optional(),
  }),
  // ツールの呼び出しのひとまとまりが終わり、次にモデルを呼ぶ前。agent_id は、サブエージェントの中で起きたときだけ付く
  z.object({ session_id: sessionId, hook_event_name: z.literal("PostToolBatch"), agent_id: z.string().optional() }),
  z.object({
    session_id: sessionId,
    hook_event_name: z.enum(["UserPromptSubmit", "Stop", "Interrupt", "StopFailure"]),
    transcript_path: z.string().min(1).optional(),
    cwd: z.string().optional(),
    // 人の発言（UserPromptSubmit だけ）。S<番号> を探すのに使い、書き残さない
    prompt: z.string().optional().catch(undefined),
    // 応答を終えたときに残っている裏の作業。形が違っても、ほかの役目は止めない
    background_tasks: z.array(z.unknown()).optional().catch(undefined),
    // サブエージェントの中で起きたときだけ付く
    agent_id: z.string().optional(),
  }),
]);

type HookInput = z.infer<typeof hookInputSchema>;
type QuestionInput = Extract<HookInput, { tool_name: string }>;
type BatchInput = Extract<HookInput, { hook_event_name: "PostToolBatch" }>;
type ConversationInput = Exclude<HookInput, QuestionInput | BatchInput>;
type TurnInput = Extract<HookInput, { background_tasks?: unknown }>;
/** コンテナに置かれる、短いセッション ID の一覧（`numbers`）とプロジェクトの設定の写し（`project`）と対話の言語（`language`）とユーザーの ndf設定（`settings`）の置き場と、リポジトリを取得した場所（`work`） */
type ContextFiles = { readonly numbers: string; readonly project: string; readonly language: string; readonly settings: string; readonly work?: string; readonly ndf: CommandRunner };
/** hook が呼ばれた会話の置き場と、起動のしかた。`startedMs` は、この hook のプロセスが始まった時刻 */
type HookContext = { readonly place: HookPlace; readonly io: Io; readonly noRelay: boolean; readonly interactive: boolean; readonly startedMs: number; readonly files: ContextFiles };

/** 起動の引数と、置き場の差し替え。`wait` なら裏でフロントの文を待つ。`startedMs` は、このプロセスが始まった時刻 */
type HookOptions = { wait?: boolean; startedMs?: number; numbersFile?: string; projectFile?: string; languageFile?: string; featuresFile?: string; workDir?: string; awaitingFile?: string; ndf?: CommandRunner };

/**
 * hook の本体。標準入力の JSON から、始まった会話のセッションファイルを書き、終わった会話のものを消す（nd ランタイムは、消えたら残りを送り切る）。
 * 会話を止めないよう、何が起きても 0 を返す。標準出力は Claude Code が読むので、フロントの答えを渡すときと、応答の途中にフロントの文を渡すときと、中継が送る文の印を残すときと、短いセッション ID を会話の文脈として渡すときのほかは何も出さない。
 * `wait` なら裏でフロントの文を待ち、来たら標準エラーに出して 2 を返す（Claude Code が会話へ渡す）。`startedMs` は、このプロセスが始まった時刻
 */
export async function hookCommand(io: Io, relayRoot: string = RELAY_ROOT, signal?: AbortSignal, opts: HookOptions = {}): Promise<number> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of io.stdin) chunks.push(Buffer.from(chunk));
    // 開発コンテナの会話も、ここでは許しを見ずに待つ。許していない間は、nd ランタイムが何も置かない
    const place = (await devContainerPlace(io)) ?? (await containerPlace(io.home, relayRoot));
    // PC に残った、前の版が入れた hook から呼ばれた
    if (place === null) return 0;
    const given: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const tool = toolHookInput.safeParse(given);
    if (tool.success) {
      await onTool(tool.data, place, io, opts);
      return 0;
    }
    const input = hookInputSchema.parse(given);
    // 会話が始まったら、端末の表示をほかのセッションへ渡さない（stopped-session.ts）。ほかの役目が失敗しても消えるよう、先に行う
    if (input.hook_event_name === "SessionStart" && !("dev" in place) && underOrganizerRelay(io.env)) await rm(opts.awaitingFile ?? AWAITING_FILE, { force: true }).catch(() => undefined);
    // 人が話しかけられない会話は、セッションファイルも印も書かず、問いも文も受け渡さない
    if (!(await speaksToPerson(place, input.session_id, io.env))) return 0;
    return await onInput(input, place, io, signal, opts);
  } catch {
    // 例外の文には入力の一部が入り得るので出さない
    io.err("nd ランタイム: この会話をフロントと連携するファイルを読み書きできませんでした");
  }
  return 0;
}

/**
 * 設定の口の hook（settings-hooks.ts）。フィーチャートグルが On の開発のセッションだけで動く。人と話さない会話（ワーカー）でも動き、使える口に合わせて文を変える。
 * 中で失敗したら何も出さず、元の操作を通す
 */
async function onTool(input: ToolHookInput, place: HookPlace, io: Io, opts: HookOptions): Promise<void> {
  try {
    if (place.dev === true || !(await hasSessionSettings(opts.featuresFile ?? SESSION_FEATURES_FILE)) || !(await inDevelopmentSession(opts.workDir))) return;
    const isWorker = !(await speaksToPerson(place, input.session_id, io.env));
    const output = await settingsHookOutput(input, { relay: place.dir, env: io.env, isWorker });
    if (output !== null) io.out(output);
  } catch {
    // 例外の文には、書く中身の一部が入り得るので出さない
    io.err("nd ランタイム: 設定の案内と秘密の値の確認に失敗したので、止めずに通しました");
  }
}

/** 出来事の種類ごとの役目に渡す。終了コードを返す */
async function onInput(input: HookInput, place: HookPlace, io: Io, signal: AbortSignal | undefined, opts: HookOptions): Promise<number> {
  const noRelay = (io.env[NO_RELAY_ENV] ?? "") !== "";
  if ("tool_name" in input) {
    await onQuestion(place.dir, input, io, noRelay, signal);
    return 0;
  }
  const files = contextFilesOf(io, opts);
  // 会話の圧縮でも SessionStart が来る。始まりの時刻を変えない。圧縮で消えた短いセッション ID と設定の写しは伝え直す
  if ("source" in input && input.source === "compact") {
    if (opts.wait !== true) await giveStartContext(place, input.session_id, files, io);
    return 0;
  }
  // 待つ hook があると、対話でない起動（`claude -p`）は終わらなくなる
  const interactive = !noRelay && io.env[ENTRYPOINT_ENV] === INTERACTIVE_ENTRYPOINT;
  if (input.hook_event_name === "PostToolBatch") {
    await passContext(place.dir, input, io, interactive);
    return 0;
  }
  return await onConversation(input, { place, io, noRelay, interactive, startedMs: opts.startedMs ?? createClock().epochMs(), files }, opts.wait === true, signal);
}

const contextFilesOf = (io: Io, opts: HookOptions): ContextFiles => ({
  numbers: opts.numbersFile ?? SESSION_NUMBERS_FILE,
  project: opts.projectFile ?? SESSION_PROJECT_FILE,
  language: opts.languageFile ?? SESSION_LANGUAGE_FILE,
  settings: pcSettingsPath(io.env, io.home, "user"),
  ndf: opts.ndf ?? createCommandRunner("ndf", io.env),
  ...(opts.workDir === undefined ? {} : { work: opts.workDir }),
});

/** 質問のツールの出来事。問いが開いたらフロントの答えを待って渡し、答えが通ったら閉じる */
async function onQuestion(relay: string, input: QuestionInput, io: Io, noRelay: boolean, signal: AbortSignal | undefined): Promise<void> {
  if (input.hook_event_name === "PostToolUse") return await closeQuestion(relay, input.session_id, input.tool_input, input.tool_response);
  if (noRelay) return;
  const answered = await waitForAnswer(relay, input.session_id, input.tool_input, createClock().epochMs(), signal);
  if (answered !== null) io.out(answered);
}

/** ツールの実行の切れ目に、応答の途中にフロントから送った文を、会話の文脈として渡す。サブエージェントも同じ会話の ID で呼ぶので、人の文は、人と話している会話にだけ渡す */
async function passContext(relay: string, input: BatchInput, io: Io, interactive: boolean): Promise<void> {
  const text = interactive && input.agent_id === undefined ? await takeMessage(relay, input.session_id) : null;
  if (text !== null) io.out(contextOutput(input.hook_event_name, text));
}

/** 会話と作業の、始まりと終わりの出来事。終了コードを返す */
async function onConversation(input: ConversationInput, at: HookContext, wait: boolean, signal: AbortSignal | undefined): Promise<number> {
  // サブエージェントの応答が切れても、会話の応答は続いている
  if (input.hook_event_name === "StopFailure" && input.agent_id !== undefined) return 0;
  if (input.hook_event_name === "Stop" || input.hook_event_name === "Interrupt" || input.hook_event_name === "StopFailure") await endTurn(input, at);
  // 応答の終わりの hook は、待つ hook（hook-settings.ts の WAIT）だけなので、待つ前に写す
  if (input.hook_event_name === "Stop") await copyHandoffs(at);
  // 前の版の設定は `hook wait` で呼ぶ。この hook が受け取った文は会話に届かないので、待たない（hook-settings.ts の WAIT）
  if (input.hook_event_name === "Interrupt" || input.hook_event_name === "StopFailure") return 0;
  if (wait) return at.interactive ? await passMessage(input, at, signal) : 0;
  switch (input.hook_event_name) {
    case "SessionStart":
      await startSession(input, at);
      await copyHandoffs(at);
      break;
    case "SessionEnd":
      await closeSession(at.place.dir, input.session_id);
      await copyHandoffs(at);
      break;
    case "UserPromptSubmit":
      await startTurn(input, at);
      break;
    case "Stop":
      break;
  }
  return 0;
}

/**
 * 会話の始まりと終わりと応答の終わりに、clone の引継ぎ文書を共有ディレクトリへ写す（session-handoffs.md の「写しの決まり」）。nd ランタイムが変わったものだけを送る。
 * セッションのコンテナだけで、開発コンテナでは写さない。写せなくても、会話は止めない
 */
async function copyHandoffs({ place, files }: HookContext): Promise<void> {
  if (place.dev === true) return;
  await noteHandoffs(place.dir, await readSessionProject(files.project), files.work).catch(() => undefined);
}

async function endTurn(input: TurnInput, { place, noRelay, interactive, startedMs }: HookContext): Promise<void> {
  // 作業の印より先に書く。後に書くと、その間に読まれた回が、裏の作業の無い指示待ちになる
  if (!noRelay && input.background_tasks !== undefined) await noteBackground(place.dir, input.session_id, input.background_tasks, startedMs);
  await endWorking(place.dir, input.session_id, startedMs);
  if (interactive) await endWork(place.dir, input.session_id, startedMs, input.hook_event_name !== "Stop");
}

/** フロントの文を待ち、来たら標準エラーに出して 2 を返す。裏の作業（ndf run など）が残っていても待つ。何時間も続くことがあり、その終わりの知らせと重なれば UserPromptSubmit の hook が文を引き取る */
async function passMessage(input: ConversationInput, { place, io, startedMs }: HookContext, signal: AbortSignal | undefined): Promise<number> {
  const claude = await claudeProcess(io.env);
  // 中継が Claude Code を止めると、この hook だけが残ることがある。渡す相手のいない文を受け取らない
  const listening = async (): Promise<boolean> => claude === null || (await processStart(claude.pid).catch(() => claude.started)) === claude.started;
  // 作業の始まりから控える hook は、Esc で止められたか、誤りで切れたときだけ、その時刻から待つ。ふつうに終われば Stop の hook が待つ
  const idleMs = input.hook_event_name === "UserPromptSubmit" ? await waitForInterrupt(place.dir, input.session_id, startedMs, signal, listening) : startedMs;
  const text = idleMs === null ? null : await waitForMessage(place.dir, input.session_id, idleMs, signal, listening);
  if (text === null) return 0;
  io.err(text);
  return 2;
}

async function startTurn(input: TurnInput, { place, io, noRelay, interactive, startedMs, files }: HookContext): Promise<void> {
  // hook を置く前から続いている会話には、始まりの知らせが来ない。次の発言で知らせる
  const transcriptPath = input.transcript_path;
  if (place.dev === true && transcriptPath !== undefined && !(await exists(sessionPath(place.dir, input.session_id)))) await writeSession(place, { ...input, transcript_path: transcriptPath }, io, { noRelay, interactive });
  if (interactive) await startWork(place.dir, input.session_id, startedMs);
  if (!noRelay) await startWorking(place.dir, input.session_id, startedMs, io.env, interactive);
  await giveTurnContext(place, input, files, io);
}

async function startSession(input: Exclude<ConversationInput, TurnInput>, { place, io, noRelay, interactive, files }: HookContext): Promise<void> {
  const claude = interactive ? await claudeProcess(io.env) : null;
  const relayPrompt = claude !== null && (await isRelayPrompt(place.dir, input.session_id, claude, io.env, io.home).catch(() => false));
  await writeSession(place, input, io, { noRelay, interactive });
  // 中継の印は、そのままの 1 行で会話ログに残す（relay-prompt.ts）。短いセッション ID は、中継が送る文の hook で伝える
  if (relayPrompt) io.out(RELAY_PROMPT_MARK);
  if (place.dev === true || (!relayPrompt && (await giveStartContext(place, input.session_id, files, io)))) return;
  // 一覧をまだ受け取っていない（始めた直後）か、中継の印を出した。次の発言の hook で伝える
  await writeFileAtomic(numbersOwedPath(place.dir, input.session_id), "", 0o600);
}

/** 会話の文脈として渡す hook の出力。Claude Code は additionalContext を Claude に渡す */
const contextOutput = (event: "SessionStart" | "UserPromptSubmit" | "PostToolBatch", text: string): string => JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });

/**
 * セッションのコンテナの会話の始まりに、対話の言語と、自分の短いセッション ID と一覧、プロジェクトの設定の写しの要約を伝える。一覧をまだ受け取っていなければ偽を返す（次の発言で伝える）。
 * 始まりは、開始・再開・圧縮の後。中継が切り替えた会話は、中継が送る文の hook（giveTurnContext）で伝える
 */
async function giveStartContext(place: HookPlace, sessionId: string, files: ContextFiles, io: Io): Promise<boolean> {
  if (place.dev === true) return false;
  const numbers = await readSessionNumbers(files.numbers);
  const project = await projectNews(place, sessionId, files, true);
  const texts = [await languageNews(files), await guideNews(place, sessionId, files, true), numbers === null ? null : startContext(numbers), project].filter((text) => text !== null);
  if (texts.length > 0) io.out(contextOutput("SessionStart", texts.join("\n\n")));
  return numbers !== null;
}

/** 人の発言の S<番号> がどのセッションかを伝える。中継が起動し直した会話では、始まりの分もここで伝える。進め方か設定の写しが前に伝えたものから変わっていれば、それも伝える */
async function giveTurnContext(place: HookPlace, input: TurnInput, files: ContextFiles, io: Io): Promise<void> {
  if (place.dev === true) return;
  const owed = numbersOwedPath(place.dir, input.session_id);
  const owing = await exists(owed);
  const numbers = await readSessionNumbers(files.numbers);
  if (numbers !== null && owing) await rm(owed, { force: true });
  const texts = [owing ? await languageNews(files) : null, await guideNews(place, input.session_id, files, owing), numbers !== null && owing ? startContext(numbers) : null, numbers === null ? null : mentionContext(numbers, input.prompt ?? ""), await projectNews(place, input.session_id, files, false)].filter((text) => text !== null);
  if (texts.length > 0) io.out(contextOutput("UserPromptSubmit", texts.join("\n\n")));
}

/** 会話の始まりに送る「（言語）で応答してください」。対話の言語が置かれていなければ null */
async function languageNews(files: ContextFiles): Promise<string | null> {
  const language = await readSessionLanguage(files.language);
  return language === null ? null : languageContext(language);
}

/** 会話へ伝える、進め方が変わった知らせ。変わっていないか、今の進め方を読めなければ null。`start` なら会話の始まり。伝えたものの控えを会話ごとに残す */
async function guideNews(place: HookPlace, sessionId: string, files: ContextFiles, start: boolean): Promise<string | null> {
  const now = guideModeIn(await readTextOrNull(files.settings));
  if (now === null) return null;
  const toldPath = guideToldPath(place.dir, sessionId);
  const told = await readTextOrNull(toldPath);
  const news = guideModeNews(told, now, start);
  if (news !== null || (start && told === null)) {
    await mkdir(join(place.dir, "sessions"), { recursive: true, mode: 0o700 });
    await writeFileAtomic(toldPath, now, 0o600);
  }
  return news;
}

/**
 * 会話へ伝える、設定の写しの要約。`start` なら会話の始まり（圧縮の後を含む）で、いつも伝える。そうでなければ、前に伝えたものから変わったときだけ伝える
 * （まだ伝えていなければ要約、伝えた後に変わったなら変わった知らせ）。サブリポジトリの巡回の設定がマージされて変わったときも、要約が変わるので伝わる。伝えたものの控えを会話ごとに残す。写しが無ければ null
 */
async function projectNews(place: HookPlace, sessionId: string, files: ContextFiles, start: boolean): Promise<string | null> {
  const project = await readSessionProject(files.project);
  if (project === null) return null;
  const [patrols, mission] = await Promise.all([readProjectPatrols(project, files.ndf), inMissionSession(files.work)]);
  const toldPath = projectToldPath(place.dir, sessionId);
  const news = projectNewsSince(start ? null : parseToldProject(await readTextOrNull(toldPath)), project, patrols, mission);
  if (news === null) return null;
  await mkdir(join(place.dir, "sessions"), { recursive: true, mode: 0o700 });
  await writeFileAtomic(toldPath, JSON.stringify(news.told), 0o600);
  return news.text;
}

/**
 * 会話を、人が話す会話としてセッションの一覧に出すか。セッションのコンテナでは、セッションの中継が起動した会話だけを出す。
 * 会話の AI が中継の外から始めた Claude Code（`claude -p` も対話の形も）は、同じ名前と短い ID の別のセッションに見え、本物の会話の状態も取り違えるため（#1457）。
 * 既にセッションファイルのある会話は、中継の見分けを知らない前の版の hook が始めたものなので、出し続ける。開発コンテナでは、端末で始めた会話をみな出す
 */
async function speaksToPerson(place: HookPlace, id: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (place.dev === true || !sessionContainerId.safeParse(place.id).success) return true;
  if (await exists(sessionPath(place.dir, id))) return true;
  return await sessionRelayed(place.dir, id, await claudeProcess(env), env).catch(() => false);
}

const sessionPath = (relay: string, id: string): string => join(relay, "sessions", `${id}.json`);

type HookPlace = { readonly id: string; readonly dir: string; /** フロントから表示を始めた開発コンテナ */ readonly dev?: true };

/** 会話のセッションファイルを書く。前の作業の印は消す */
async function writeSession(container: HookPlace, input: { session_id: string; transcript_path: string; source?: string | undefined; cwd?: string | undefined }, io: Io, { noRelay, interactive }: { noRelay: boolean; interactive: boolean }): Promise<void> {
  const relay = container.dir;
  const configDir = io.env.CLAUDE_CONFIG_DIR;
  const claude = await claudeProcess(io.env);
  // つなぎが分からなくても、会話は送る
  const continues = interactive && claude !== null ? await continueChain(relay, { id: input.session_id, source: input.source }, claude, io.env).catch(() => null) : null;
  const file = {
    session_id: input.session_id,
    name: basename(input.cwd ?? ""),
    // 開発コンテナの会話と、中継の外の会話（前の版の hook が始めた会話）は、人が話す会話とする
    role: container.dev === true ? "organizer" : (relayRole(io.env) ?? "organizer"),
    started_at: createClock().iso(),
    container_id: container.id,
    // 収集コンテナは、ボリュームの中の実パスでないと読めない
    transcript_path: await resolveExisting(input.transcript_path),
    ...(configDir === undefined || configDir === "" ? {} : { config_dir: configDir }),
    ...(noRelay ? { relay: false } : {}),
    ...(claude === null ? {} : { process: claude }),
    ...(continues === null ? {} : { continues }),
  };
  if (isSkipped(parseSessionFile(file, input.session_id, container.id))) throw new Error("セッションファイルの形が合わない");
  await mkdir(join(relay, "sessions"), { recursive: true, mode: 0o700 });
  if (container.dev === true) await noteProjects(relay, dirname(dirname(input.transcript_path)));
  // 落ちた会話を続けたときに、前の作業と裏の作業の印を残さない
  await rm(workingPath(relay, input.session_id), { force: true });
  await rm(backgroundPath(relay, input.session_id), { force: true });
  // 中継が切り替えのときに止めた前の会話には、SessionEnd が来ないことがある
  const previous = continues?.at(-1);
  if (previous !== undefined) await closeSession(relay, previous);
  await writeFileAtomic(sessionPath(relay, input.session_id), JSON.stringify(file), 0o600);
}

/** 会話ログの置き場（`projects`）へのリンクを残す。読む側は、ここに残した置き場の下だけを開く。会話が終わった後も、残りを読むのに使う */
async function noteProjects(relay: string, projects: string): Promise<void> {
  if (basename(projects) !== "projects") return;
  const real = await resolveExisting(projects);
  const links = join(relay, PROJECTS_LINKS);
  await mkdir(links, { recursive: true, mode: 0o700 });
  await symlink(real, join(links, sha256Hex(real).slice(0, 16))).catch((error: unknown) => {
    if (!isErrno(error, "EEXIST")) throw error;
  });
}

/** 終わった会話のセッションファイルと印を消し、問いと文の受け渡しを閉じる */
async function closeSession(relay: string, id: string): Promise<void> {
  for (const path of [sessionPath(relay, id), workingPath(relay, id), backgroundPath(relay, id), statusPath(relay, id), thresholdsPath(relay, id), numbersOwedPath(relay, id), projectToldPath(relay, id), guideToldPath(relay, id)]) await rm(path, { force: true });
  await closeSessionQuestions(relay, id);
  await closeSessionMessages(relay, id);
}

/** この hook を呼んだ Claude Code のプロセス。分からなければ null（会話の状態を「分からない」として出す） */
async function claudeProcess(env: NodeJS.ProcessEnv): Promise<SessionProcess | null> {
  const pid = Number(env[PID_ENV]);
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  const started = await processStart(pid).catch(() => null);
  return started === null ? null : { pid, started };
}

/**
 * 作業が始まった印を置く。セッションファイルのプロセスが今のものと違えば（前の版の hook が書いた、など）直す。
 * つなぎが無ければ見分け直す。始まりを前の版の hook が受けた会話は、中継の並びに載らず、次の切り替えでつながらなくなる
 */
async function startWorking(relay: string, id: string, startedMs: number, env: NodeJS.ProcessEnv, interactive: boolean): Promise<void> {
  const path = join(relay, "sessions", `${id}.json`);
  const text = await readTextOrNull(path);
  if (text === null) return;
  await writeFileAtomic(workingPath(relay, id), String(startedMs), 0o600);
  const file = JSON.parse(text) as Record<string, unknown>;
  const claude = await claudeProcess(env);
  if (claude === null) return;
  const continues = interactive && file["continues"] === undefined ? await continueChain(relay, { id, source: undefined }, claude, env).catch(() => null) : null;
  if (continues === null && JSON.stringify(file["process"]) === JSON.stringify(claude)) return;
  await writeFileAtomic(path, JSON.stringify({ ...file, process: claude, ...(continues === null ? {} : { continues }) }), 0o600);
}

/** 作業の印を消す。この hook の起動が遅れ、その間に次の作業が始まっていれば残す */
async function endWorking(relay: string, id: string, startedMs: number): Promise<void> {
  const path = workingPath(relay, id);
  if (Number((await readTextOrNull(path)) ?? 0) <= startedMs) await rm(path, { force: true });
}

const backgroundTask = z.object({ id: z.string().min(1) });

/**
 * 応答を終えたときに残っている裏の作業を書く。前から残っているものは、初めて見つけた時刻を保つ。残っていなければ印を消す。
 * コマンドの文と出力は会話の中身なので書かない
 */
async function noteBackground(relay: string, id: string, tasks: readonly unknown[], nowMs: number): Promise<void> {
  const path = backgroundPath(relay, id);
  if (tasks.length === 0) return await rm(path, { force: true });
  // 会話が無ければ（終わった後に遅れて来た）、印だけを残さない
  if ((await readTextOrNull(join(relay, "sessions", `${id}.json`))) === null) return;
  const before = await readBackground(relay, id);
  const keys = tasks.map((task, i) => backgroundTask.safeParse(task).data?.id ?? `#${i}`);
  await writeFileAtomic(path, JSON.stringify(Object.fromEntries(keys.map((key) => [key, before[key] ?? Math.floor(nowMs)]))), 0o600);
}

/**
 * フロントから表示を始めた開発コンテナの中なら、そのコンテナの ID と共有ディレクトリ。配布物の隣の `container-id` で見分ける（PC とセッションのコンテナには無い）。
 * ホームをほかのコンテナと共有していても混ざらないよう、ホームの下は見ない。共有ディレクトリは、動かした利用者ごとに分ける
 */
async function devContainerPlace(io: Io): Promise<HookPlace | null> {
  const base = dirname(io.scriptPath);
  const id = (await readTextOrNull(join(base, DEV_CONTAINER_ID_FILE)))?.trim();
  if (id === undefined || !containerId.safeParse(id).success) return null;
  const dir = join(base, DEV_RELAY_DIR, String(io.uid), id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return { id, dir, dev: true };
}

/** 共有のボリュームに置き場を持つコンテナ（セッションのコンテナ）の中なら、そのコンテナの ID と共有ディレクトリ。ほかは null */
export async function containerPlace(home: string, relayRoot: string): Promise<{ id: string; dir: string } | null> {
  const id = (await readTextOrNull(join(home, ".config", "nd-relay", "container-id")))?.trim();
  if (!containerId.safeParse(id).success || id === undefined) return null;
  const dir = join(relayRoot, id);
  const info = await stat(dir).catch(() => null);
  return info?.isDirectory() === true ? { id, dir } : null;
}

/** 実パス。会話ログは最初の発言までは無いことがあるので、あるところまでを実パスにして残りをつなぐ */
async function resolveExisting(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isErrno(error, "ENOENT") || dirname(path) === path) throw error;
    return join(await resolveExisting(dirname(path)), basename(path));
  }
}

/** セッションのコンテナの ID は、セッションの ID そのもの。開発コンテナの ID（名前と乱数）とは形が違う */
const sessionContainerId = idOf("ses");

/** hook と statusLine を利用者の settings.json に入れる。コンテナの中でだけ動き、PC では何も変えない */
export async function hookInstallCommand(io: Io, relayRoot: string = RELAY_ROOT): Promise<number> {
  const place = await containerPlace(io.home, relayRoot);
  if (place === null) {
    io.err("hook-install は、セッションのコンテナの中で実行します。PC のシェルで始めた Claude Code の会話はフロントに出ません。何も変更していません");
    return 1;
  }
  const install = await prepareHook(currentSettingsPath(io), sessionContainerId.safeParse(place.id).success, io);
  if (install === null) return 1;
  const dir = stateDir(io.platform, io.env, io.home);
  const runtime = join(dir, RUNTIME_FILE);
  if ((await sha256OfFile(io.scriptPath)) !== (await sha256OfFileOrNull(runtime))) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(runtime, await readFile(io.scriptPath), 0o600);
  }
  const { path, statusLine } = await install(runtimeCall(await stableNodePath(io, "hook-install"), runtime));
  io.out(`Claude Code の hook をインストールしました: ${path}`);
  if (!statusLine) io.out("statusLine は既に設定されているので、変更していません。モデル・使用率・料金はフロントに出ません");
  io.out(`これから始める会話をフロントへ送り、フロントからメッセージを送信することと、Claude Code の質問に回答することができます。送らない会話は ${NO_RELAY_ENV}=1 を付けて claude を起動してください。アンインストールするには hook-uninstall を実行します`);
  return 0;
}

/** 入れた hook と statusLine だけを利用者の settings.json から外す。PC では、この PC の写しを呼ぶものだけを外す */
export async function hookUninstallCommand(io: Io, relayRoot: string = RELAY_ROOT): Promise<number> {
  const inContainer = (await containerPlace(io.home, relayRoot)) !== null;
  const isOwn = inContainer ? anyRuntimeHook : hookCalling(join(stateDir(io.platform, io.env, io.home), RUNTIME_FILE));
  const result = await removeHook(currentSettingsPath(io), isOwn, io);
  if (result === "unreadable") return 1;
  io.out(result === "none" ? "Claude Code の hook はインストールされていません。やることはありません" : `Claude Code の hook をアンインストールしました: ${result.removed}`);
  return 0;
}
