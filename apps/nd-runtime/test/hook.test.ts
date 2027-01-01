import { spawn, type ChildProcess } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { hookCommand } from "../src/hook.ts";
import { sessionLanguageText } from "../src/session-language.ts";
import * as messages from "../src/messages.ts";
import { main } from "../src/main.ts";
import * as questions from "../src/questions.ts";
import type * as RelayChainModule from "../src/relay-chain.ts";
import { listSessions } from "../src/sessions.ts";
import { processStart } from "../src/processes.ts";
import type * as SessionLanguageModule from "../src/session-language.ts";
import type * as SessionNumbersModule from "../src/session-numbers.ts";
import type * as SessionProjectModule from "../src/session-project.ts";
import { fakeIo, homebrewNode, type FakeIo } from "./support.ts";

// セッションのコンテナの中でテストを流すと、既定の置き場にその会話の本物のファイルがある。読むと結果が変わるので、無いパスにする
vi.mock("../src/session-language.ts", async (importOriginal) => ({ ...(await importOriginal<typeof SessionLanguageModule>()), SESSION_LANGUAGE_FILE: "/nonexistent/language.json" }));
vi.mock("../src/session-numbers.ts", async (importOriginal) => ({ ...(await importOriginal<typeof SessionNumbersModule>()), SESSION_NUMBERS_FILE: "/nonexistent/session-numbers.json" }));
vi.mock("../src/session-project.ts", async (importOriginal) => ({ ...(await importOriginal<typeof SessionProjectModule>()), SESSION_PROJECT_FILE: "/nonexistent/project.json" }));
// 会話の始まりの hook は、会話を待っている印を消す。本物の印を消さない
vi.mock("../src/relay-chain.ts", async (importOriginal) => ({ ...(await importOriginal<typeof RelayChainModule>()), AWAITING_FILE: "/nonexistent/awaiting-conversation" }));

const SESSION = "0190a0b0-0000-7000-8000-00000000000c";

const { listMessages } = messages;
const { listQuestions } = questions;
const realTimeout = globalThis.setTimeout;
/** hook が次に見に行くまでの長さ（questions.ts の POLL_MS） */
const POLL_MS = 500;
let placing = false;
// hook の見回りを、待たずに進める。文か答えを置いている間は進めず、置いた直後の状態を hook が先に変えないようにする
beforeEach(() => {
  vi.stubGlobal("setTimeout", (run: () => void, ms?: number) => {
    const step = (): void => (placing ? void realTimeout(step, 5) : run());
    return ms === POLL_MS ? realTimeout(step, 5) : realTimeout(run, ms);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});
async function whilePaused<T>(place: () => Promise<T>): Promise<T> {
  placing = true;
  try {
    // 見に行っている途中の hook が、待ちに戻るまで
    await new Promise((resolve) => realTimeout(resolve, 20));
    return await place();
  } finally {
    placing = false;
  }
}
const putMessage = (...args: Parameters<typeof messages.putMessage>) => whilePaused(() => messages.putMessage(...args));
const putAnswer = (...args: Parameters<typeof questions.putAnswer>) => whilePaused(() => questions.putAnswer(...args));

let home: string;
let state: string;
let relayRoot: string;
let relayDir: string;
let settings: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-hook-")));
  state = join(home, ".local", "state", "nd-runtime");
  relayRoot = join(home, "nd-relay");
  settings = join(home, ".claude", "settings.json");
  relayDir = join(relayRoot, "dev-1");
  await mkdir(join(home, ".claude", "projects"), { recursive: true });
  // 設置の手順を済ませた開発コンテナの中
  await mkdir(relayDir, { recursive: true });
  await mkdir(join(home, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(home, ".config", "nd-relay", "container-id"), "dev-1\n");
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** 設置の手順を済ませていない所（PC）にする */
const outsideContainer = (): Promise<void> => rm(join(home, ".config", "nd-relay"), { recursive: true });

/** 配布物の代わりのファイルから、コマンドを 1 回打つ */
async function run(
  command: string,
  over: { args?: string[]; stdin?: string; env?: NodeJS.ProcessEnv; script?: string; uid?: number; execPath?: string } = {},
): Promise<FakeIo & { code: number }> {
  const fake = fakeIo({ home, env: over.env ?? {}, ...(over.stdin === undefined ? {} : { stdin: over.stdin }) });
  fake.io.scriptPath = over.script ?? join(state, "nd-runtime.mjs");
  if (over.execPath !== undefined) fake.io.execPath = over.execPath;
  const code = await main([command, ...(over.args ?? [])], fake.io.env, { io: fake.io, uid: over.uid ?? 1000, relayRoot });
  return { ...fake, code };
}

const transcript = (): string => join(home, ".claude", "projects", "-work-app", `${SESSION}.jsonl`);
const input = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ session_id: SESSION, transcript_path: transcript(), cwd: "/work/app", hook_event_name: "SessionStart", source: "startup", ...over });

describe("hook", () => {
  it("SessionStart の入力から listSessions が読めるセッションファイルを書き、SessionEnd で消す。標準出力には何も出さない", async () => {
    const started = await run("hook", { stdin: input() });
    expect([started.code, started.out, started.err]).toEqual([0, [], []]);
    expect(await listSessions(relayDir, "dev-1")).toEqual([
      { containerId: "dev-1", sessionId: SESSION, name: "app", role: "organizer", startedAt: expect.any(String), transcriptPath: transcript() },
    ]);
    expect((await run("hook", { stdin: input({ hook_event_name: "SessionEnd", reason: "other" }) })).code).toBe(0);
    expect(await listSessions(relayDir, "dev-1")).toEqual([]);
  });

  it("ND_RUNTIME_NO_RELAY を付けて起動した会話は、送らない印（relay: false）を持つ", async () => {
    await run("hook", { stdin: input(), env: { ND_RUNTIME_NO_RELAY: "1" } });
    expect(await listSessions(relayDir, "dev-1")).toMatchObject([{ sessionId: SESSION, noRelay: true }]);
  });

  it("CLAUDE_CONFIG_DIR を設定のディレクトリとして書き、会話の圧縮では書き直さない", async () => {
    const env = { CLAUDE_CONFIG_DIR: "/example/claude" };
    await run("hook", { stdin: input(), env });
    const [first] = await listSessions(relayDir, "dev-1");
    expect(first).toMatchObject({ configDir: "/example/claude" });
    await run("hook", { stdin: input({ source: "compact", cwd: "/other" }), env });
    expect(await listSessions(relayDir, "dev-1")).toEqual([first]);
  });

  it("開発コンテナの中では、コンテナの共有ディレクトリへ、ボリュームの中の実パスで書く（会話ログがまだ無くても、root でも）", async () => {
    const dir = join(relayRoot, "dev-1");
    await mkdir(join(dir, "projects"), { recursive: true });
    await rm(join(home, ".claude", "projects"), { recursive: true });
    await symlink(join(dir, "projects"), join(home, ".claude", "projects"));
    expect((await run("hook", { stdin: input(), uid: 0 })).code).toBe(0);
    expect(await listSessions(dir, "dev-1")).toMatchObject([
      { containerId: "dev-1", sessionId: SESSION, transcriptPath: join(dir, "projects", "-work-app", `${SESSION}.jsonl`) },
    ]);
  });

  it("壊れた入力・置き場の外を指す ID・書けない場所でも 0 で終わり、入力の中身を出さない", async () => {
    for (const stdin of ["", "{ひみつ", "[]", input({ session_id: "../ひみつ" }), input({ transcript_path: 1 })]) {
      const result = await run("hook", { stdin });
      expect([result.code, result.out]).toEqual([0, []]);
      expect(result.err.join("\n")).not.toContain("ひみつ");
    }
    expect(await readdir(home)).not.toContain(".local");
    // セッションファイルの置き場にファイルがあり、ディレクトリを作れない
    await writeFile(join(relayDir, "sessions"), "");
    expect((await run("hook", { stdin: input() })).code).toBe(0);
    expect((await run("hook", { stdin: input({ hook_event_name: "SessionEnd" }) })).code).toBe(0);
  });
});

describe("hook: フロントから表示を始めた開発コンテナ（#793）", () => {
  const ID = "web-dev-1-a1b2c3";
  let base: string;
  const script = () => join(base, "nd-runtime.mjs");
  const place = () => join(base, "relay", "1000", ID);
  beforeEach(async () => {
    base = join(home, "opt-nd-runtime");
    await mkdir(base);
    await writeFile(join(base, "container-id"), `${ID}\n`);
  });

  it("hook を置く前から続いている会話は、次の発言でセッションファイルを書き、会話ログの置き場を残す。ホームの設置の跡は見ない", async () => {
    const started = await run("hook", { script: script(), stdin: input({ hook_event_name: "UserPromptSubmit", source: undefined }) });
    expect([started.code, started.out, started.err]).toEqual([0, [], []]);
    expect(await listSessions(place(), ID)).toMatchObject([{ containerId: ID, sessionId: SESSION, transcriptPath: transcript() }]);
    expect(await listSessions(relayDir, "dev-1")).toEqual([]);
    const links = join(place(), "projects-links");
    expect(await Promise.all((await readdir(links)).map((name) => realpath(join(links, name))))).toEqual([join(home, ".claude", "projects")]);
    await run("hook", { script: script(), stdin: input({ hook_event_name: "SessionEnd", reason: "other" }) });
    expect(await listSessions(place(), ID)).toEqual([]);
  });

  it("送らない印を付けて起動した会話には、途中からでも印を残す", async () => {
    await run("hook", { script: script(), stdin: input({ hook_event_name: "UserPromptSubmit", source: undefined }), env: { ND_RUNTIME_NO_RELAY: "1" } });
    expect(await listSessions(place(), ID)).toMatchObject([{ sessionId: SESSION, noRelay: true }]);
  });

  it("対話の会話では、止まっている間にフロントの文を、質問が出ている間にフロントの答えを受け取る（#794）", async () => {
    const env = { CLAUDE_CODE_ENTRYPOINT: "cli" };
    await run("hook", { script: script(), stdin: input(), env });
    const waiting = run("hook", { script: script(), args: ["wait"], stdin: input({ hook_event_name: "Stop", source: undefined }), env });
    await vi.waitFor(async () => expect(await listMessages(place())).toMatchObject([{ phase: "idle" }]));
    await putMessage(place(), SESSION, { input_id: "inp_0190a0b0-0000-7000-8000-000000000001", text: "続けて" });
    expect(await waiting).toMatchObject({ code: 2, err: ["続けて"] });
    const question = { hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "どれにしますか", header: "選択", options: [{ label: "A" }, { label: "B" }], multiSelect: false }] } };
    const asking = run("hook", { script: script(), stdin: input(question), env });
    await vi.waitFor(async () => expect(await listQuestions(place())).toMatchObject([{ open: true }]));
    await putAnswer(place(), SESSION, (await listQuestions(place()))[0]!.question_id, { input_id: "inp_0190a0b0-0000-7000-8000-000000000002", answers: ["B"] });
    expect(JSON.parse((await asking).out[0]!)).toMatchObject({ hookSpecificOutput: { decision: { behavior: "allow", updatedInput: { answers: { どれにしますか: "B" } } } } });
  });
});

describe("hook: コンテナの外（PC に残った hook）", () => {
  it("どの出来事でも、何も書かず、待たずに 0 で終わる", async () => {
    await outsideContainer();
    await mkdir(state, { recursive: true });
    const question = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "進めますか", options: [{ label: "はい" }] }] } };
    const env = { CLAUDE_CODE_ENTRYPOINT: "cli" };
    for (const stdin of [input(), input({ hook_event_name: "PermissionRequest", ...question }), input({ hook_event_name: "UserPromptSubmit" }), input({ hook_event_name: "SessionEnd" }), "{"]) {
      const result = await run("hook", { stdin, env });
      expect([result.code, result.out, result.err]).toEqual([0, [], []]);
    }
    const waited = await run("hook", { args: ["wait"], stdin: input({ hook_event_name: "Stop", background_tasks: [] }), env });
    expect([waited.code, waited.out, waited.err]).toEqual([0, [], []]);
    expect([await readdir(state), await readdir(relayDir)]).toEqual([[], []]);
  });
});

describe("hook: 会話の状態", () => {
  const env = { CLAUDE_PID: String(process.pid), CLAUDE_CODE_ENTRYPOINT: "sdk-cli" };
  const prompt = (): string => input({ hook_event_name: "UserPromptSubmit" });
  const event = (name: string): string => input({ hook_event_name: name, background_tasks: [{}] });
  const read = async () => (await listSessions(relayDir, "dev-1"))[0];

  it("Claude Code のプロセスをセッションファイルに残し、UserPromptSubmit から Stop・Interrupt・StopFailure までを作業の途中にする（対話でない起動でも）", async () => {
    const own = { pid: process.pid, started: await processStart(process.pid) };
    await run("hook", { stdin: input(), env });
    expect(await read()).toMatchObject({ process: own });
    for (const end of ["Stop", "Interrupt", "StopFailure"]) {
      await run("hook", { stdin: prompt(), env });
      expect(await read()).toMatchObject({ process: own, working: true });
      // 会話の圧縮は、作業の途中でも起きる
      await run("hook", { stdin: input({ source: "compact" }), env });
      expect(await read()).toMatchObject({ working: true });
      expect((await run("hook", { args: ["wait"], stdin: event(end), env })).code).toBe(0);
      expect(await read()).not.toHaveProperty("working");
    }
  });

  it("応答を終えたときに残っている裏の作業の数と、初めて見つけた時刻を残す。残っていなければ消し、コマンドの文は書かない（#762）", async () => {
    const stop = async (tasks: unknown, startedMs: number, name = "Stop"): Promise<void> => {
      const fake = fakeIo({ home, env, stdin: input({ hook_event_name: name, ...(tasks === undefined ? {} : { background_tasks: tasks }) }) });
      fake.io.scriptPath = join(state, "nd-runtime.mjs");
      expect(await hookCommand(fake.io, relayRoot, undefined, { wait: true, startedMs })).toBe(0);
    };
    await run("hook", { stdin: input(), env });
    await stop([{ id: "b1", command: "npm run secret-job" }], 1_000);
    expect(await read()).toMatchObject({ background: { count: 1, since: 1_000 } });
    await stop([{ id: "b1" }, { id: "b2" }], 5_000);
    expect(await read()).toMatchObject({ background: { count: 2, since: 1_000 } });
    const written = await readFile(join(relayDir, "sessions", `${SESSION}.background`), "utf8");
    expect(written).not.toContain("secret-job");
    // 先に見つけた方が終わると、残りの時刻になる
    await stop([{ id: "b2" }], 9_000);
    expect(await read()).toMatchObject({ background: { count: 1, since: 5_000 } });
    // 一覧を渡さない版の Claude Code では、前の値を変えない
    await stop(undefined, 10_000, "Interrupt");
    expect(await read()).toMatchObject({ background: { count: 1 } });
    await stop([], 11_000);
    expect(await read()).not.toHaveProperty("background");
    await stop([{ id: "b3" }], 12_000);
    await run("hook", { stdin: input({ source: "resume" }), env });
    expect(await read()).not.toHaveProperty("background");
  });

  it("作業の途中で落ちた会話を続けると、前の作業の印を残さない。会話が終わると、印も消える", async () => {
    await run("hook", { stdin: input(), env });
    await run("hook", { stdin: prompt(), env });
    await run("hook", { stdin: input({ source: "resume" }), env });
    expect(await read()).not.toHaveProperty("working");
    await run("hook", { args: ["wait"], stdin: event("Stop"), env });
    await run("hook", { stdin: prompt(), env });
    await run("hook", { stdin: input({ hook_event_name: "SessionEnd" }), env });
    expect(await readdir(join(relayDir, "sessions"))).toEqual([]);
  });

  it("起動の遅れた Stop の hook は、次の作業の印を消さない", async () => {
    await run("hook", { stdin: input(), env });
    // hook の始まった時刻には、このプロセスの始まった時刻が入る
    const before = performance.timeOrigin - 1_000;
    await run("hook", { stdin: prompt(), env });
    const fake = fakeIo({ home, env, stdin: event("Stop") });
    fake.io.scriptPath = join(state, "nd-runtime.mjs");
    await hookCommand(fake.io, relayRoot, undefined, { wait: true, startedMs: before });
    expect(await read()).toMatchObject({ working: true });
  });

  it("前の版の hook が書いたセッションファイルには、次の指示のときにプロセスを足す。送らない会話には印を置かない", async () => {
    await run("hook", { stdin: input() });
    expect(await read()).not.toHaveProperty("process");
    await run("hook", { stdin: prompt(), env });
    expect(await read()).toMatchObject({ name: "app", process: { pid: process.pid }, working: true });
    const quiet = { ...env, ND_RUNTIME_NO_RELAY: "1" };
    await run("hook", { stdin: input(), env: quiet });
    await run("hook", { stdin: prompt(), env: quiet });
    expect(await read()).not.toHaveProperty("working");
  });
});

describe("hook: Claude Code の問い", () => {
  const QUESTION = {
    questions: [
      { question: "進めますか", header: "確認", multiSelect: false, options: [{ label: "はい", description: "進める" }, { label: "いいえ", description: "止める" }] },
      { question: "対象は", header: "対象", multiSelect: true, options: [{ label: "A" }, { label: "B" }] },
    ],
  };
  const ANSWER = { input_id: "inp_0190a0b0-0000-7000-8000-0000000000a1", answers: ["はい", "A, B"] };
  const answersOf = (answers: readonly string[]): Record<string, string | undefined> => ({ 進めますか: answers[0], 対象は: answers[1] });
  const ask = (over: Record<string, unknown> = {}): string => JSON.stringify({ session_id: SESSION, hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: QUESTION, ...over });
  const answered = (answers: readonly string[]): string => ask({ hook_event_name: "PostToolUse", tool_response: { ...QUESTION, answers: answersOf(answers) } });
  const opened = async (): Promise<string> => await vi.waitFor(async () => {
    const [question] = await listQuestions(relayDir);
    if (question?.open !== true) throw new Error("問いが開かない");
    return question.question_id;
  }, { timeout: 4_000 });

  it("問いが開いている間は印を置いて待ち、フロントの答えを置くと、問いの文ごとの答えを標準出力に返して終わる。答えが通ると結果が残り、片付けると何も残らない", async () => {
    const waiting = run("hook", { stdin: ask() });
    const questionId = await opened();
    await putAnswer(relayDir, SESSION, questionId, ANSWER);
    const result = await waiting;
    expect([result.code, result.err]).toEqual([0, []]);
    expect(JSON.parse(result.out.join(""))).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { ...QUESTION, answers: answersOf(ANSWER.answers) } } } });
    const closing = await run("hook", { stdin: answered(ANSWER.answers) });
    expect([closing.code, closing.out, closing.err]).toEqual([0, [], []]);
    expect(await listQuestions(relayDir)).toEqual([{ session_id: SESSION, question_id: questionId, open: false, answer: null, result: { input_id: ANSWER.input_id, delivered: true } }]);
    await putAnswer(relayDir, SESSION, questionId, null);
    expect(await readdir(join(relayDir, "questions"))).toEqual([]);
  });

  it("端末で先に答えると、待っている hook が何も出さずに終わり、その後のフロントの答えは置けない", async () => {
    const waiting = run("hook", { stdin: ask() });
    const questionId = await opened();
    await run("hook", { stdin: answered(["いいえ", "A"]) });
    const result = await waiting;
    expect([result.code, result.out, result.err]).toEqual([0, [], []]);
    await putAnswer(relayDir, SESSION, questionId, ANSWER);
    expect(await listQuestions(relayDir)).toEqual([]);
  });

  it("フロントの答えと同時に端末で違う答えが通ったときは、通らなかった結果が残る", async () => {
    const waiting = run("hook", { stdin: ask() });
    await putAnswer(relayDir, SESSION, await opened(), ANSWER);
    await waiting;
    await run("hook", { stdin: answered(["いいえ", "A"]) });
    expect(await listQuestions(relayDir)).toMatchObject([{ open: false, result: { input_id: ANSWER.input_id, delivered: false } }]);
  });

  it("答えの数が問いの数と違えば、通らなかった結果を残して待ち続ける", async () => {
    const waiting = run("hook", { stdin: ask() });
    await putAnswer(relayDir, SESSION, await opened(), { ...ANSWER, answers: ["はい"] });
    await vi.waitFor(async () => expect(await listQuestions(relayDir)).toMatchObject([{ open: true, answer: null, result: { delivered: false } }]));
    await run("hook", { stdin: answered(["はい", "A"]) });
    expect((await waiting).out).toEqual([]);
  });

  it("止められると（端末で問いを閉じた・会話を終えた）問いを閉じて 0 で終わる", async () => {
    const abort = new AbortController();
    const fake = fakeIo({ home, env: {}, stdin: ask() });
    fake.io.scriptPath = join(state, "nd-runtime.mjs");
    const waiting = hookCommand(fake.io, relayRoot, abort.signal);
    await opened();
    abort.abort();
    expect(await waiting).toBe(0);
    expect([fake.out, fake.err, await listQuestions(relayDir)]).toEqual([[], [], []]);
  });

  it("SessionEnd は、その会話の開いている問いを閉じる", async () => {
    const waiting = run("hook", { stdin: ask() });
    await opened();
    await run("hook", { stdin: input({ hook_event_name: "SessionEnd" }) });
    expect((await waiting).out).toEqual([]);
    expect(await listQuestions(relayDir)).toEqual([]);
  });

  it("送らない会話・ほかのツール・問いの無い入力では、印を置かずに終わる", async () => {
    await run("hook", { stdin: ask(), env: { ND_RUNTIME_NO_RELAY: "1" } });
    await run("hook", { stdin: ask({ tool_name: "Bash" }) });
    await run("hook", { stdin: ask({ tool_input: { questions: [] } }) });
    expect(await listQuestions(relayDir)).toEqual([]);
  });
});

describe("hook: フロントから会話へ送る文", () => {
  const CLI = { CLAUDE_CODE_ENTRYPOINT: "cli" };
  const MESSAGE = { input_id: "inp_0190a0b0-0000-7000-8000-0000000000b1", text: "（nd-factory のフロントから ops が送った）\nテストも足して" };
  const event = (name: string, over: Record<string, unknown> = {}): string => JSON.stringify({ session_id: SESSION, transcript_path: transcript(), hook_event_name: name, ...over });
  const waitHook = (stdin = event("Stop", { background_tasks: [] }), env: NodeJS.ProcessEnv = CLI) => run("hook", { args: ["wait"], stdin, env });
  const background = () => event("Stop", { background_tasks: [{ id: "b1" }] });
  const idleFile = (): string => join(relayDir, "messages", `${SESSION}.idle`);
  const idle = async (other?: string): Promise<string> => await vi.waitFor(async () => {
    const token = await readFile(idleFile(), "utf8");
    if (token === other) throw new Error("次の hook が待ち始めない");
    return token;
  }, { timeout: 4_000 });
  const standby = async (other?: string): Promise<string> => await vi.waitFor(async () => {
    const token = await readFile(join(relayDir, "messages", `${SESSION}.standby`), "utf8");
    if (token === other) throw new Error("次の hook が控えない");
    return token;
  }, { timeout: 4_000 });
  /** 始まった時刻を決めて hook を動かす */
  const hookAt = async (name: string, startedMs: number, wait: boolean) => {
    const fake = fakeIo({ home, env: CLI, stdin: event(name) });
    fake.io.scriptPath = join(state, "nd-runtime.mjs");
    return { code: await hookCommand(fake.io, relayRoot, undefined, { wait, startedMs }), err: fake.err };
  };
  const put = (message: typeof MESSAGE | null = MESSAGE) => putMessage(relayDir, SESSION, message);

  it("起動・作業の終わりに待ち、置いた文を標準エラーに出して終了コード 2 で終わる。同じ文をもう一度置いても渡らない", async () => {
    for (const stdin of [event("SessionStart", { source: "startup" }), event("Stop", { background_tasks: [] })]) {
      const waiting = waitHook(stdin);
      await idle();
      expect(await put()).toMatchObject({ handed: null, message: MESSAGE.input_id });
      const result = await waiting;
      expect([result.code, result.out, result.err]).toEqual([2, [], [MESSAGE.text]]);
      expect(await listMessages(relayDir)).toEqual([{ session_id: SESSION, phase: "busy", message: null, handed: MESSAGE.input_id }]);
      const again = waitHook();
      await idle();
      expect(await put()).toMatchObject({ phase: "idle", message: null, handed: MESSAGE.input_id });
      await run("hook", { stdin: event("UserPromptSubmit"), env: CLI });
      expect((await again).code).toBe(0);
      await put(null);
      expect(await listMessages(relayDir)).toEqual([{ session_id: SESSION, phase: "busy", message: null, handed: null }]);
    }
  });

  it("作業の始まりから控えた hook が、Esc で止めた後に待って文を渡す。続けて止めても渡し、Interrupt の hook は受け取らない（#841）", async () => {
    let last: string | undefined;
    // 前の版の設定は、Interrupt でも `hook wait` を呼ぶ
    for (const [startedMs, wait] of [[1_000, false], [3_000, true]] as const) {
      await hookAt("UserPromptSubmit", startedMs, false);
      const waiting = hookAt("UserPromptSubmit", startedMs, true);
      last = await standby(last);
      // 応答の途中に置いた文も、止めた後に渡る
      expect(await put()).toMatchObject({ phase: "busy", message: MESSAGE.input_id });
      expect(await hookAt("Interrupt", startedMs + 1_000, wait)).toEqual({ code: 0, err: [] });
      expect(await waiting).toEqual({ code: 2, err: [MESSAGE.text] });
      await put(null);
    }
  });

  it("応答が誤りで切れても、作業の途中の印を消し、控えていた hook が、途中に置いた文も後から置いた文も渡す。サブエージェントの応答が切れても終わりにしない（#3308）", async () => {
    await run("hook", { stdin: input(), env: CLI });
    let last: string | undefined;
    for (const [startedMs, placedFirst] of [[1_000, true], [3_000, false]] as const) {
      await hookAt("UserPromptSubmit", startedMs, false);
      const waiting = hookAt("UserPromptSubmit", startedMs, true);
      last = await standby(last);
      if (placedFirst) await put();
      const failed = async (over: Record<string, unknown>) => {
        const fake = fakeIo({ home, env: CLI, stdin: event("StopFailure", { error: "unknown", ...over }) });
        fake.io.scriptPath = join(state, "nd-runtime.mjs");
        expect(await hookCommand(fake.io, relayRoot, undefined, { startedMs: startedMs + 1_000 })).toBe(0);
        return (await listSessions(relayDir, "dev-1"))[0];
      };
      expect(await failed({ agent_id: "a1" })).toMatchObject({ working: true });
      expect(await failed({})).not.toHaveProperty("working");
      if (!placedFirst) {
        await idle();
        await put();
      }
      expect(await waiting).toEqual({ code: 2, err: [MESSAGE.text] });
      await put(null);
    }
  });

  it("次の作業が始まるか、作業がふつうに終わると、控えていた hook は文を受け取らずに終わる（#841）", async () => {
    const first = hookAt("UserPromptSubmit", 1_000, true);
    const token = await standby();
    const second = hookAt("UserPromptSubmit", 2_000, true);
    await standby(token);
    expect(await first).toEqual({ code: 0, err: [] });
    const stop = hookAt("Stop", 3_000, true);
    expect(await second).toEqual({ code: 0, err: [] });
    await idle();
    await put();
    expect(await stop).toEqual({ code: 2, err: [MESSAGE.text] });
  });

  it("! や / で始まる文も、シェルでも命令としても実行せず、送った文のまま会話へ渡す（#782）", async () => {
    const made = join(home, "made-by-shell");
    for (const [i, line] of [`! touch ${made}`, `!touch ${made}`, `$(touch ${made})`, "/clear"].entries()) {
      const message = { input_id: `inp_0190a0b0-0000-7000-8000-0000000000c${i}`, text: `（nd-factory のフロントから ops が送った）\n${line}` };
      const waiting = waitHook();
      await idle();
      await put(message);
      const result = await waiting;
      expect([result.code, result.out, result.err]).toEqual([2, [], [message.text]]);
      await put(null);
    }
    expect(await readdir(home)).not.toContain("made-by-shell");
  });

  it("裏の作業が残る終わりでも待ち、送った文をすぐ渡す（#764）", async () => {
    const waiting = waitHook(background());
    await idle();
    await put();
    expect([(await waiting).code, (await waiting).err]).toEqual([2, [MESSAGE.text]]);
  });

  // 裏の作業の終わりの知らせでも、Claude Code は UserPromptSubmit の hook を呼ぶ
  const notice = async () => {
    const told = await run("hook", { stdin: event("UserPromptSubmit"), env: CLI });
    // 0 で終わり、何も出さなければ、知らせはそのまま会話へ届く
    expect([told.code, told.out, told.err]).toEqual([0, [], []]);
  };

  it("裏の作業の終わりの知らせが、文を渡した直後に来ても、知らせを止めず、文をもう一度渡さない（#764）", async () => {
    const first = waitHook(background());
    await idle();
    await put();
    expect((await first).err).toEqual([MESSAGE.text]);
    await notice();
    const next = waitHook(background());
    await idle();
    expect(await put()).toMatchObject({ message: null, handed: MESSAGE.input_id });
    await notice();
    expect([(await next).code, (await next).err]).toEqual([0, []]);
  });

  it("裏の作業の終わりの知らせが、置いた文を hook が受け取る前に来ると、文は残り、次の終わりに 1 回だけ渡す（#764）", async () => {
    const first = waitHook(background());
    await idle();
    await writeFile(idleFile(), "gone");
    expect((await first).code).toBe(0);
    expect(await put()).toMatchObject({ message: MESSAGE.input_id });
    await notice();
    expect(await listMessages(relayDir)).toEqual([{ session_id: SESSION, phase: "busy", message: MESSAGE.input_id, handed: null }]);
    const next = waitHook(background());
    expect([(await next).code, (await next).err]).toEqual([2, [MESSAGE.text]]);
  });

  it("端末で作業が始まると待つのをやめる。作業中に置いた文は、ツールを使わなければ作業の終わりに渡る（#1023）", async () => {
    const waiting = waitHook();
    await idle();
    await run("hook", { stdin: event("UserPromptSubmit"), env: CLI });
    expect([(await waiting).code, (await waiting).err]).toEqual([0, []]);
    expect(await put()).toEqual({ session_id: SESSION, phase: "busy", message: MESSAGE.input_id, handed: null });
    const stopped = await waitHook();
    expect([stopped.code, stopped.out, stopped.err]).toEqual([2, [], [MESSAGE.text]]);
  });

  it("作業中に置いた文は、次のツールの実行の切れ目で 1 回だけ会話へ渡る。サブエージェントの切れ目・対話でない起動・送らない会話では渡さない（#1023）", async () => {
    const boundary = async (over: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = CLI) => {
      const { code, out, err } = await run("hook", { stdin: event("PostToolBatch", { tool_calls: [], ...over }), env });
      return { code, out, err };
    };
    const nothing = { code: 0, out: [], err: [] };
    await run("hook", { stdin: event("UserPromptSubmit"), env: CLI });
    expect(await boundary()).toEqual(nothing);
    await put();
    expect(await boundary({ agent_id: "a8c5683288bb68567" })).toEqual(nothing);
    expect(await boundary({}, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" })).toEqual(nothing);
    expect(await boundary({}, { ...CLI, ND_RUNTIME_NO_RELAY: "1" })).toEqual(nothing);
    const { code, out, err } = await boundary();
    expect([code, err]).toEqual([0, []]);
    expect(out.map((line) => JSON.parse(line) as unknown)).toEqual([{ hookSpecificOutput: { hookEventName: "PostToolBatch", additionalContext: MESSAGE.text } }]);
    expect(await put()).toEqual({ session_id: SESSION, phase: "busy", message: null, handed: MESSAGE.input_id });
    expect(await boundary()).toEqual(nothing);
    // 同じ応答の中で、次の文も渡る
    await put(null);
    await put();
    expect((await boundary()).out).toHaveLength(1);
  });

  it("再開した会話が続きを始める文の作業をしている間に、止まっている間に送った文が 1 回だけ渡り、作業の終わりにもう一度は渡らない（#2450）", async () => {
    await run("hook", { stdin: event("SessionStart", { source: "resume" }), env: CLI });
    await run("hook", { stdin: event("UserPromptSubmit", { prompt: "nd-factory からの自動の連絡" }), env: CLI });
    await put();
    const boundary = async () => (await run("hook", { stdin: event("PostToolBatch", { tool_calls: [] }), env: CLI })).out.map((line) => JSON.parse(line) as unknown);
    expect(await boundary()).toEqual([{ hookSpecificOutput: { hookEventName: "PostToolBatch", additionalContext: MESSAGE.text } }]);
    expect(await boundary()).toEqual([]);
    expect(await put()).toMatchObject({ message: null, handed: MESSAGE.input_id });
  });

  it("次の hook が待ち始めると前の hook は終わり、文は 1 回だけ渡る", async () => {
    const first = waitHook();
    const token = await idle();
    const second = waitHook();
    await idle(token);
    expect((await first).code).toBe(0);
    await put();
    expect((await second).code).toBe(2);
  });

  it("起動が遅れ、その間に次の作業が始まっていた hook は待たない", async () => {
    expect((await hookAt("UserPromptSubmit", 2_000, false)).code).toBe(0);
    expect((await hookAt("Stop", 1_000, true)).code).toBe(0);
    expect(await listMessages(relayDir)).toMatchObject([{ phase: "busy" }]);
  });

  it("会話が終わると、文を受け取れない状態になる", async () => {
    const waiting = waitHook();
    await idle();
    await run("hook", { stdin: event("SessionEnd"), env: CLI });
    expect((await waiting).code).toBe(0);
    expect(await put()).toMatchObject({ phase: "closed", message: null });
    expect(await listMessages(relayDir)).toEqual([]);
  });

  it("対話でない起動（claude -p）・送らない会話・会話の圧縮では、待たずに終わる", async () => {
    for (const env of [{}, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }, { ...CLI, ND_RUNTIME_NO_RELAY: "1" }]) {
      expect((await waitHook(undefined, env)).code).toBe(0);
      await run("hook", { stdin: event("UserPromptSubmit"), env });
    }
    expect((await waitHook(event("SessionStart", { source: "compact" }))).code).toBe(0);
    expect(await listMessages(relayDir)).toEqual([]);
  });
});

describe("hook: 短いセッション ID（#989）", () => {
  const NUMBERS = { short_id: 12, sessions: [{ short_id: 3, name: "ログインの改善", repository: "acme/web", branch: "fix/login", state: "stopped" }] };
  let numbersFile: string;
  beforeEach(async () => {
    numbersFile = join(home, "session-numbers.json");
    await writeFile(numbersFile, JSON.stringify(NUMBERS));
  });
  /** hook を 1 回打ち、標準出力の JSON の文脈を返す。何も出さなければ null */
  const contextOf = async (stdin: string, script?: string): Promise<{ event: string; text: string } | null> => {
    const fake = fakeIo({ home, env: {}, stdin });
    fake.io.scriptPath = script ?? join(state, "nd-runtime.mjs");
    expect(await hookCommand(fake.io, relayRoot, undefined, { numbersFile, projectFile: join(home, "project.json") })).toBe(0);
    expect(fake.err).toEqual([]);
    if (fake.out.length === 0) return null;
    const { hookSpecificOutput } = JSON.parse(fake.out.join("\n")) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    return { event: hookSpecificOutput.hookEventName, text: hookSpecificOutput.additionalContext };
  };
  const prompt = (text: string): string => input({ hook_event_name: "UserPromptSubmit", source: undefined, prompt: text });

  it("会話の始まりと圧縮の後に、自分の短いセッション ID と、ほかのセッションの一覧を文脈として渡す", async () => {
    for (const source of ["startup", "compact"]) {
      const given = await contextOf(input({ source }));
      expect(given?.event).toBe("SessionStart");
      expect(given?.text).toContain("このセッションの短いセッション ID は S12 です");
      expect(given?.text).toContain("- S3: 「ログインの改善」 acme/web (fix/login) [stopped]");
    }
  });

  it("一覧が上限で切られていれば、残りの数と全部を見る方法を足す。数の無い一覧には足さない（#4026）", async () => {
    expect((await contextOf(input()))?.text).not.toContain("ほかに");
    await writeFile(numbersFile, JSON.stringify({ ...NUMBERS, sessions_remaining: 7 }));
    expect((await contextOf(input()))?.text).toContain("[stopped]\n- ほかに 7 件ある（ここには載せていない）。全部は、nd-factory のフロントのセッションの一覧で見られる");
  });

  it("利用者の発言の S<番号> が一覧にあれば、どのセッションかを文脈として渡す。無ければ何も出さない", async () => {
    expect(await contextOf(prompt("S3 の件と s12 の続きを見て"))).toEqual({
      event: "UserPromptSubmit",
      text: "nd-factory: 発言の中の短いセッション ID:\n- S3: 「ログインの改善」 acme/web (fix/login) [stopped]\n- S12: このセッション自身",
    });
    for (const text of ["Amazon S4 の設定", "#S3 と ABS3", "S 3"]) expect(await contextOf(prompt(text))).toBeNull();
  });

  it("中継が起動し直した会話では、次の発言で始まりの分も 1 回だけ渡す", async () => {
    // SessionStart の hook が中継の印を出したときに置くもの（中継の見分けは relay-chain.test.ts）
    await mkdir(join(relayDir, "sessions"), { recursive: true });
    await writeFile(join(relayDir, "sessions", `${SESSION}.numbers`), "");
    expect((await contextOf(prompt("続けて")))?.text).toContain("このセッションの短いセッション ID は S12 です");
    expect(await contextOf(prompt("続けて"))).toBeNull();
  });

  it("始めた直後で一覧をまだ受け取っていなければ何も出さず、置かれた後の次の発言で 1 回渡す。開発コンテナでは何も出さない", async () => {
    await rm(numbersFile);
    expect(await contextOf(input())).toBeNull();
    expect(await contextOf(prompt("続けて"))).toBeNull();
    await writeFile(numbersFile, JSON.stringify(NUMBERS));
    expect((await contextOf(prompt("続けて")))?.text).toContain("このセッションの短いセッション ID は S12 です");
    expect(await contextOf(prompt("続けて"))).toBeNull();
    const base = join(home, "opt-nd-runtime");
    await mkdir(base);
    await writeFile(join(base, "container-id"), "web-dev-1-a1b2c3\n");
    expect(await contextOf(input(), join(base, "nd-runtime.mjs"))).toBeNull();
  });
});

describe("hook: プロジェクトの設定の写し（#1143）", () => {
  const PROJECT = {
    name: "acme-web",
    consultation: false,
    repositories: [
      { github_repo: "acme/web", primary: true },
      { github_repo: "acme/plugins", primary: false },
    ],
    secrets: [
      { name: "ACME_TOKEN", kind: "env", description: "社内のレジストリへの push" },
      { name: "ACME_CONFIG", kind: "file", description: null },
      { name: "SLACK_BOT_TOKEN", kind: "env", description: "Slack への投稿", label: "Slack の Bot User OAuth Token" },
      { name: "KUBECONFIG", kind: "file", description: null, label: "Kubernetes の kubeconfig" },
    ],
    clouds: ["aws"],
  };
  let projectFile: string;
  beforeEach(async () => {
    projectFile = join(home, "project.json");
    await writeFile(projectFile, JSON.stringify(PROJECT));
    patrols = { "acme/plugins": {} };
    schemaKeys = ["queue.sub_patrols"];
    asked = [];
  });
  /** 主リポジトリの設定 queue.sub_patrols の値（null なら書いていない）。"refused" なら読むのを断り、"timeout" なら時間切れで投げる */
  let patrols: Readonly<Record<string, unknown>> | "refused" | "timeout" | null;
  /** NDF が知っている設定のキー */
  let schemaKeys: readonly string[];
  /** 打った場所と引数 */
  let asked: string[];
  const ndf: CommandRunner = async (args, opts) => {
    asked.push(`${opts?.cwd} ${args.join(" ")}`);
    if (args[1] === "schema") return { code: 0, stdout: JSON.stringify({ items: schemaKeys.map((key) => ({ key })) }), stderr: "" };
    if (patrols === "timeout") throw Object.assign(new Error("時間切れ"), { code: "ETIMEDOUT" });
    if (patrols === "refused") return { code: 2, stdout: JSON.stringify({ items: [] }), stderr: "" };
    return { code: 0, stdout: JSON.stringify({ items: [{ value: patrols }] }), stderr: "" };
  };

  /** hook を 1 回打ち、標準出力の JSON の文脈を返す。何も出さなければ null。短いセッション ID の一覧は置かない */
  const contextOf = async (stdin: string): Promise<{ event: string; text: string } | null> => {
    const fake = fakeIo({ home, env: {}, stdin });
    fake.io.scriptPath = join(state, "nd-runtime.mjs");
    expect(await hookCommand(fake.io, relayRoot, undefined, { numbersFile: join(home, "none.json"), projectFile, workDir: home, ndf })).toBe(0);
    expect(fake.err).toEqual([]);
    if (fake.out.length === 0) return null;
    const { hookSpecificOutput } = JSON.parse(fake.out.join("\n")) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    return { event: hookSpecificOutput.hookEventName, text: hookSpecificOutput.additionalContext };
  };
  const prompt = (text: string): string => input({ hook_event_name: "UserPromptSubmit", source: undefined, prompt: text });

  it("会話の始まりと圧縮の後に、リポジトリ・シークレットの名前と用途・クラウドの連携を、問われずに文脈として渡す", async () => {
    for (const source of ["startup", "compact"]) {
      const given = await contextOf(input({ source }));
      expect(given?.event).toBe("SessionStart");
      for (const part of [
        "プロジェクト「acme-web」の設定",
        "- acme/web（主リポジトリ。clone の場所は /work/web）",
        "- acme/plugins（サブリポジトリ。clone の場所は /work/plugins）",
        "利用者に問わずに ndf supervisor の計画へ加えてよい",
        "ラベル nd-factory-needs と、本文の「必要な理由: 要望」（利用者が求めたもの）か「必要な理由: owner/repo#番号」",
        "人が計画から外したサブリポジトリ（その clone で ndf supervisor --leave を打ったもの）は加え直さない",
        "- ACME_TOKEN（環境変数に値）: 社内のレジストリへの push",
        "- ACME_CONFIG（環境変数にファイルのパス）: 用途の説明は無い",
        "- SLACK_BOT_TOKEN（Slack の Bot User OAuth Token。環境変数に値）: Slack への投稿",
        "- KUBECONFIG（Kubernetes の kubeconfig。環境変数にファイルのパス）\n",
        "クラウドの連携: AWS",
      ])
        expect(given?.text).toContain(part);
      // 残りの数の無い写し（切っていないか、前の版の API が送ったもの）
      expect(given?.text).not.toContain("ほかに");
    }
  });

  it("リポジトリとシークレットが上限で切られていれば、それぞれに残りの数と全部を見る方法を足す（#4026）", async () => {
    await writeFile(projectFile, JSON.stringify({ ...PROJECT, repositories_remaining: 3, secrets_remaining: 2 }));
    const text = (await contextOf(input()))?.text;
    expect(text).toContain("/work/plugins）\n- ほかに 3 件ある（ここには載せていない）。全部は、nd-factory のフロントのプロジェクトの設定の「リポジトリ」で見られる");
    expect(text).toContain("環境変数にファイルのパス）\n- ほかに 2 件ある（ここには載せていない）。渡したシークレットの全部の名前は、環境変数 ND_SECRET_NAMES で見られる");
  });

  it.each([
    ["メインと同じ", { "acme/plugins": "same_as_main" }, "- acme/plugins: メインと同じ"],
    ["巡回しない", { "acme/plugins": {} }, "- acme/plugins: 巡回しない"],
    ["選んだ種類と頻度", { "Acme/Plugins": { discover: { interval_seconds: 86400 }, docs: {} } }, "- acme/plugins: 選んだ種類だけ: 課題発見（interval_seconds=86400）、文書の巡回"],
    ["ほかのサブリポジトリだけを選んである", { "acme/docs": {} }, "- acme/plugins: まだ選んでいない（「巡回しない」を書く Pull Request のマージを待つ間は、計画に加えていない）"],
    ["主リポジトリに設定が無い", null, "- acme/plugins: まだ選んでいない（「巡回しない」を書く Pull Request のマージを待つ間は、計画に加えていない）"],
  ])("サブリポジトリの巡回を、主リポジトリの設定から伝える: %s（#2684）", async (_name, values, line) => {
    patrols = values;
    const text = (await contextOf(input()))?.text ?? "";
    expect(text).toContain(line);
    expect(text).toContain("「メインと同じ」のサブリポジトリは、主リポジトリと同じに扱い");
    expect(text).not.toContain("queue.sub_repository");
    expect(asked).toContain("/work/web settings get queue.sub_patrols");
  });

  it("値の無いサブリポジトリは計画へ加えないと伝え、値のあるものだけを、問わずに加えてよいと伝える（#2842）", async () => {
    await writeFile(projectFile, JSON.stringify({ ...PROJECT, repositories: [...PROJECT.repositories, { github_repo: "acme/docs", primary: false }] }));
    patrols = { "acme/docs": {} };
    const text = (await contextOf(input()))?.text ?? "";
    expect(text).toContain("サブリポジトリ acme/docs は、利用者の許可が出ているものとみなし、利用者に問わずに");
    expect(text).toContain("サブリポジトリ acme/plugins は、巡回をまだ選んでいないので、ndf supervisor の計画へ加えない");
    expect(text).toContain("名前を公開してよければ人が値を書く");
    patrols = null;
    expect((await contextOf(input()))?.text).not.toContain("問わずに");
    patrols = "refused";
    expect((await contextOf(input()))?.text).not.toContain("問わずに");
  });

  it("マージされて巡回の値が変わったら、動いている会話の次の発言で 1 回だけ知らせ、再開の後も同じ値を伝える（#2684）", async () => {
    patrols = { "acme/plugins": {} };
    await contextOf(input());
    patrols = { "acme/plugins": "same_as_main" };
    const changed = (await contextOf(prompt("続けて")))?.text ?? "";
    expect(changed).toMatch(/^nd-factory: プロジェクトの設定が変わった。/);
    expect(changed).toContain("- acme/plugins: メインと同じ");
    expect(await contextOf(prompt("続けて"))).toBeNull();
    expect((await contextOf(input({ source: "resume" })))?.text).toContain("- acme/plugins: メインと同じ");
  });

  describe.each([["時間切れ", "timeout" as const], ["失敗", "refused" as const]])("巡回の設定の読み取りが%sになったとき（#2896）", (_name, failure) => {
    it("前に読めた値があれば何も知らせず、その後に同じ値を読めても知らせない", async () => {
      await contextOf(input());
      patrols = failure;
      expect(await contextOf(prompt("続けて"))).toBeNull();
      patrols = { "acme/plugins": {} };
      expect(await contextOf(prompt("続けて"))).toBeNull();
    });

    it("その後に読めた値が変わっていれば、変わったと知らせる", async () => {
      await contextOf(input());
      patrols = failure;
      await contextOf(prompt("続けて"));
      patrols = { "acme/plugins": "same_as_main" };
      const changed = (await contextOf(prompt("続けて")))?.text ?? "";
      expect(changed).toMatch(/^nd-factory: プロジェクトの設定が変わった。/);
      expect(changed).toContain("- acme/plugins: メインと同じ");
    });

    it("読めない間にフロントの設定が変われば、巡回は前に読めた値のまま知らせる", async () => {
      await contextOf(input());
      patrols = failure;
      await writeFile(projectFile, JSON.stringify({ ...PROJECT, clouds: ["gcp"] }));
      const changed = (await contextOf(prompt("続けて")))?.text ?? "";
      expect(changed).toMatch(/^nd-factory: プロジェクトの設定が変わった。/);
      expect(changed).toContain("クラウドの連携: Google Cloud");
      expect(changed).toContain("- acme/plugins: 巡回しない");
    });

    it.each(["startup", "compact"])("会話の始まりと圧縮の後（%s）は、前に読めていても読めなかったことと確かめ方を伝え、次に読めたら、変わったとは言わずに 1 回だけ値を渡す", async (source) => {
      await contextOf(input());
      patrols = failure;
      const start = (await contextOf(input({ source })))?.text ?? "";
      expect(start).toContain("サブリポジトリの巡回の設定を読めなかった。主リポジトリの clone で ndf settings get queue.sub_patrols を打って確かめる");
      expect(await contextOf(prompt("続けて"))).toBeNull();
      patrols = { "acme/plugins": {} };
      const read = (await contextOf(prompt("続けて")))?.text ?? "";
      expect(read).toMatch(/^nd-factory: このセッションのプロジェクト「acme-web」の設定/);
      expect(read).toContain("- acme/plugins: 巡回しない");
      expect(await contextOf(prompt("続けて"))).toBeNull();
    });
  });

  it.each([
    ["設定を知らない", ["queue.sub_repository"], "refused" as const],
    ["設定も前の印も知っている", ["queue.sub_patrols", "queue.sub_repository"], { "acme/plugins": "same_as_main" }],
  ])("巡回の設定を受けない版の NDF では、前の印で見分ける説明を渡す: %s（#2684）", async (_name, keys, values) => {
    schemaKeys = keys;
    patrols = values;
    const text = (await contextOf(input()))?.text ?? "";
    expect(text).toContain("ndf settings get queue.sub_repository を打って見分ける");
    expect(text).toContain("巡回を戻したものなので、主リポジトリと同じに扱い");
    expect(text).not.toContain("queue.sub_patrols");
  });

  it.each([
    ["設定のファイルが壊れている", "refused" as const],
    ["知らない形の値", { "acme/plugins": "weekly" }],
  ])("巡回の設定を受ける版で値を読めなければ、読めなかったことを伝え、前の印は案内しない: %s（#2684）", async (_name, values) => {
    patrols = values;
    const text = (await contextOf(input()))?.text ?? "";
    expect(text).toContain("サブリポジトリの巡回の設定を読めなかった");
    expect(text).not.toContain("queue.sub_repository");
  });

  it("相談では、同じ設定を渡し、計画へは加えないことを伝える", async () => {
    await writeFile(projectFile, JSON.stringify({ ...PROJECT, consultation: true, secrets: [], clouds: [] }));
    const text = (await contextOf(input()))?.text ?? "";
    for (const part of ["- acme/plugins（サブリポジトリ", "相談なので、ndf supervisor の計画へは加えない", "渡したシークレットは無い", "クラウドの連携: 無い"]) expect(text).toContain(part);
    expect(text).not.toContain("問わずに");
    expect(asked).toEqual([]);
  });

  it.each([["ミッションのセッション", true], ["開発のセッション", false]])("%s では、シークレットの名前を渡し、値を書かない案内を添えるか: ミッションなら添えない（#2823）", async (_name, mission) => {
    if (mission) {
      await mkdir(join(home, ".nd"), { recursive: true });
      await writeFile(join(home, ".nd", "mission"), "mission/ses_1 thm_1 \n");
    }
    const text = (await contextOf(input()))?.text ?? "";
    expect(text).toContain("- ACME_TOKEN（環境変数に値）");
    expect(text.includes("値を会話・ファイル・コミットに書かない")).toBe(!mission);
  });

  it("フロントで設定が変わったら、動いている会話の次の発言で 1 回だけ知らせる。変わらなければ何も出さない", async () => {
    await contextOf(input());
    expect(await contextOf(prompt("続けて"))).toBeNull();
    await writeFile(projectFile, JSON.stringify({ ...PROJECT, repositories: [...PROJECT.repositories, { github_repo: "acme/docs", primary: false }] }));
    const changed = await contextOf(prompt("続けて"));
    expect(changed?.event).toBe("UserPromptSubmit");
    expect(changed?.text).toMatch(/^nd-factory: プロジェクトの設定が変わった。/);
    expect(changed?.text).toContain("- acme/docs（サブリポジトリ");
    expect(await contextOf(prompt("続けて"))).toBeNull();
  });

  it("写しが会話の始まりの後に置かれたら、次の発言で要約を渡す。写しが無ければ何も出さない", async () => {
    await rm(projectFile);
    expect(await contextOf(input())).toBeNull();
    expect(await contextOf(prompt("続けて"))).toBeNull();
    await writeFile(projectFile, JSON.stringify(PROJECT));
    expect((await contextOf(prompt("続けて")))?.text).toMatch(/^nd-factory: このセッションのプロジェクト「acme-web」の設定/);
  });
});

describe("hook: 対話の言語（#1208）", () => {
  const NUMBERS = { short_id: 12, sessions: [] };
  let languageFile: string;
  beforeEach(async () => {
    languageFile = join(home, "language.json");
    await writeFile(languageFile, sessionLanguageText("ja"));
    await writeFile(join(home, "session-numbers.json"), JSON.stringify(NUMBERS));
  });
  /** hook を 1 回打ち、標準出力の JSON の文脈を返す。何も出さなければ null。プロジェクトの設定の写しは置かない */
  const contextOf = async (stdin: string): Promise<{ event: string; text: string } | null> => {
    const fake = fakeIo({ home, env: {}, stdin });
    fake.io.scriptPath = join(state, "nd-runtime.mjs");
    expect(await hookCommand(fake.io, relayRoot, undefined, { numbersFile: join(home, "session-numbers.json"), projectFile: join(home, "none.json"), languageFile })).toBe(0);
    expect(fake.err).toEqual([]);
    if (fake.out.length === 0) return null;
    const { hookSpecificOutput } = JSON.parse(fake.out.join("\n")) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    return { event: hookSpecificOutput.hookEventName, text: hookSpecificOutput.additionalContext };
  };
  const prompt = (text: string): string => input({ hook_event_name: "UserPromptSubmit", source: undefined, prompt: text });
  const ASK = "日本語で応答してください。";

  it("セッションの開始・再開（restart）・圧縮の後の最初に、「（言語）で応答してください」を会話へ送る", async () => {
    for (const source of ["startup", "resume", "compact"]) {
      const given = await contextOf(input({ source }));
      expect(given?.event).toBe("SessionStart");
      expect(given?.text).toMatch(/^nd-factory: 利用者が nd-factory のフロントで選んだ対話の言語は日本語である。日本語で応答してください。/);
    }
  });

  it("選んだ言語の名前で送る", async () => {
    await writeFile(languageFile, sessionLanguageText("en"));
    expect((await contextOf(input()))?.text).toContain("英語で応答してください。");
  });

  it("中継が切り替えた会話では、次の発言（中継が送る文）で 1 回だけ送る。ふつうの発言では送らない", async () => {
    expect((await contextOf(prompt("続けて")))?.text ?? "").not.toContain(ASK);
    await mkdir(join(relayDir, "sessions"), { recursive: true });
    await writeFile(join(relayDir, "sessions", `${SESSION}.numbers`), "");
    expect((await contextOf(prompt("続けて")))?.text).toContain(ASK);
    expect((await contextOf(prompt("続けて")))?.text ?? "").not.toContain(ASK);
  });

  it("言語が置かれていなければ（前の版の API）、送らない", async () => {
    await rm(languageFile);
    expect((await contextOf(input()))?.text ?? "").not.toContain("で応答してください");
  });
});

describe("hook: 進め方（#1709）", () => {
  const BEGINNER = { version: 1, beginner: { stage: "starter" }, features: { beginner_mode: true } };
  const TO_BEGINNER = "進め方をビギナーモードに変えた";
  const TO_STANDARD = "進め方を通常モードに変えた";
  let settingsFile: string;
  beforeEach(async () => {
    settingsFile = join(home, ".config", "ndf", "settings", "user.json");
    await mkdir(join(home, ".config", "ndf", "settings"), { recursive: true });
    await writeFile(join(home, "session-numbers.json"), JSON.stringify({ short_id: 12, sessions: [] }));
  });
  const choose = (settings: object): Promise<void> => writeFile(settingsFile, JSON.stringify(settings));
  /** hook を 1 回打ち、会話へ渡した文脈を返す。何も渡さなければ空 */
  const contextOf = async (stdin: string): Promise<string> => {
    const fake = fakeIo({ home, env: {}, stdin });
    fake.io.scriptPath = join(state, "nd-runtime.mjs");
    expect(await hookCommand(fake.io, relayRoot, undefined, { numbersFile: join(home, "session-numbers.json"), projectFile: join(home, "none.json"), languageFile: join(home, "none.json") })).toBe(0);
    expect(fake.err).toEqual([]);
    return fake.out.length === 0 ? "" : (JSON.parse(fake.out.join("\n")) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  };
  const start = (source = "startup"): Promise<string> => contextOf(input({ source }));
  const say = (): Promise<string> => contextOf(input({ hook_event_name: "UserPromptSubmit", source: undefined, prompt: "続けて" }));

  it("会話の途中で切り替えると、どちらの向きも、次の発言で 1 回だけ渡す", async () => {
    await start();
    expect(await say()).toBe("");
    await choose(BEGINNER);
    expect(await say()).toContain(TO_BEGINNER);
    expect(await say()).toBe("");
    await choose({ version: 1 });
    expect(await say()).toContain(TO_STANDARD);
    expect(await say()).toBe("");
  });

  it("ビギナーモードで始まった会話には、変わったと渡さない。中継が切り替えた会話でも同じ", async () => {
    await choose(BEGINNER);
    expect(await start()).not.toContain("進め方");
    expect(await say()).toBe("");
    await rm(join(relayDir, "sessions", `${SESSION}.guide`));
    await writeFile(join(relayDir, "sessions", `${SESSION}.numbers`), "");
    expect(await say()).not.toContain("進め方");
    expect(await say()).toBe("");
  });

  it("止まっている間に切り替えた会話は、再開したときに渡す", async () => {
    await choose(BEGINNER);
    await start();
    await choose({ version: 1 });
    expect(await start("resume")).toContain(TO_STANDARD);
    expect(await say()).toBe("");
  });

  it("設定を JSON として読めない間は何も渡さず、読めたら前に伝えたものと比べる", async () => {
    await choose(BEGINNER);
    await start();
    await writeFile(settingsFile, "{");
    expect(await say()).toBe("");
    await choose(BEGINNER);
    expect(await say()).toBe("");
  });
});

describe("hook: セッションのコンテナで、中継の外から始めた会話（#1457）", () => {
  const CONTAINER = "ses_01890a5d-ac96-774b-bcce-0000000000c1";
  const [REAL, NEXT, TRIAL, CLEARED] = ["0190a0b0-0000-7000-8000-0000000000d1", "0190a0b0-0000-7000-8000-0000000000d2", "0190a0b0-0000-7000-8000-0000000000d3", "0190a0b0-0000-7000-8000-0000000000d4"];
  const children: ChildProcess[] = [];
  let dir: string;
  beforeEach(async () => {
    dir = join(relayRoot, CONTAINER);
    await mkdir(dir, { recursive: true });
    await writeFile(join(home, ".config", "nd-relay", "container-id"), `${CONTAINER}\n`);
  });
  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
  });
  /** このテストのプロセスを中継に見立て、その子を Claude Code に見立てる */
  const child = (): number => {
    const one = spawn("sleep", ["600"], { stdio: "ignore" });
    children.push(one);
    return one.pid!;
  };
  /** NDF の中継が子に渡す環境変数（relay/signals.py の launch_env）。保存先の最後の名前が中継の名前 */
  const relayEnv = (pid: number, launched: string, name = "session", entrypoint = "cli"): NodeJS.ProcessEnv => ({
    CLAUDE_PID: String(pid),
    CLAUDE_CODE_ENTRYPOINT: entrypoint,
    NDF_RELAY_SESSION: launched,
    NDF_RELAY_DIR: join(home, ".local", "state", "ndf", "relay-wrappers", name),
  });
  const hookOf = async (id: string, event: string, env: NodeJS.ProcessEnv, over: Record<string, unknown> = {}) => {
    const stdin = JSON.stringify({ session_id: id, transcript_path: join(home, ".claude", "projects", "-work-app", `${id}.jsonl`), cwd: id === TRIAL ? "/tmp/x/work" : "/work/nd-factory", hook_event_name: event, ...(event === "SessionStart" ? { source: "startup" } : {}), ...over });
    const result = await run("hook", { stdin, env });
    expect([result.code, result.err]).toEqual([0, []]);
    return result;
  };
  /** 会話を始め、1 回の作業を終える（`claude -p` の 1 回の流れ） */
  const conversation = async (id: string, env: NodeJS.ProcessEnv): Promise<void> => {
    await hookOf(id, "SessionStart", env);
    await hookOf(id, "UserPromptSubmit", env, { prompt: "試す" });
    await hookOf(id, "PostToolBatch", env);
  };
  const listed = async () => (await listSessions(dir, CONTAINER)).map((one) => ("sessionId" in one ? one.sessionId : one));
  const realEnv = (): NodeJS.ProcessEnv => relayEnv(child(), REAL);

  it("会話の AI や ndf run の担当が打った claude -p は、一覧に出ず、印も残さない", async () => {
    await hookOf(REAL, "SessionStart", realEnv());
    // 会話の中のシェルから打つと、中継の変数を受け継ぎ、親は中継でない
    await conversation(TRIAL, relayEnv(process.pid, REAL, "session", "sdk-cli"));
    // ndf run の担当（中継の外。中継の変数を持たない）
    await conversation(NEXT, { CLAUDE_PID: String(child()), CLAUDE_CODE_ENTRYPOINT: "sdk-cli" });
    expect(await listed()).toEqual([REAL]);
    const names = await readdir(dir, { recursive: true });
    expect(names.filter((name) => name.includes(TRIAL) || name.includes(NEXT))).toEqual([]);
  });

  it("中継の外から対話の形で起動した claude と、ほかの名前の中継が起動した claude も、一覧に出ない", async () => {
    await hookOf(REAL, "SessionStart", realEnv());
    // tmux の中などで、会話の AI が起動した対話の形の claude（entrypoint は本物と同じ cli）
    await conversation(TRIAL, relayEnv(process.pid, REAL));
    // 試行のために会話の AI が立てた別の中継（ndf relay spawn --name trial）
    await conversation(NEXT, relayEnv(child(), NEXT, "trial"));
    expect(await listed()).toEqual([REAL]);
  });

  it("試行の会話が後から始まっても、本物の会話は一覧に 1 つだけで、作業中・指示待ちの状態を保つ", async () => {
    const env = realEnv();
    await hookOf(REAL, "SessionStart", env);
    await hookOf(REAL, "UserPromptSubmit", env, { prompt: "進めて" });
    await conversation(TRIAL, relayEnv(process.pid, REAL));
    await hookOf(TRIAL, "Stop", relayEnv(process.pid, REAL), { background_tasks: [] });
    // 試行の会話の文を待つ hook は、待たずに終わる
    expect((await run("hook", { args: ["wait"], stdin: JSON.stringify({ session_id: TRIAL, transcript_path: join(home, "t.jsonl"), hook_event_name: "Stop", background_tasks: [] }), env: relayEnv(process.pid, REAL) })).code).toBe(0);
    expect(await listSessions(dir, CONTAINER)).toMatchObject([{ sessionId: REAL, name: "nd-factory", working: true }]);
    expect((await listMessages(dir)).map((one) => one.session_id)).toEqual([REAL]);
  });

  it("中継の起動した会話と、中継が切り替えた会話・/clear で始め直した会話は、今までどおり出る", async () => {
    const pid = child();
    await hookOf(REAL, "SessionStart", relayEnv(pid, REAL));
    // 同じ Claude Code の /clear。中継が渡した会話の ID とは違う
    await hookOf(CLEARED, "SessionStart", relayEnv(pid, REAL), { source: "clear" });
    expect(await listed()).toEqual([REAL, CLEARED]);
    // 中継が切り替えた会話は、/clear で始め直した会話の続きになる
    await hookOf(NEXT, "SessionStart", relayEnv(child(), NEXT));
    expect(await listSessions(dir, CONTAINER)).toMatchObject([{ sessionId: REAL }, { sessionId: NEXT, continues: [CLEARED] }]);
  });

  it("バトラーの中継が起動した会話は、役 butler で出し、オーガナイザーの会話が終わっても残って文を受ける（#1446）", async () => {
    const organizer = realEnv();
    await hookOf(REAL, "SessionStart", organizer);
    // バトラーの中継は、オーガナイザーの中継と別のプロセス。その子を Claude Code に見立てる
    const relay = spawn("sh", ["-c", "sleep 600 & echo $!; wait"], { stdio: ["ignore", "pipe", "ignore"] });
    children.push(relay);
    const pid = Number(await new Promise<string>((resolve) => relay.stdout.once("data", (data: Buffer) => resolve(data.toString()))));
    try {
      const butler = relayEnv(pid, NEXT, "butler");
      await hookOf(NEXT, "SessionStart", butler);
      expect(await listSessions(dir, CONTAINER)).toMatchObject([{ sessionId: REAL, role: "organizer" }, { sessionId: NEXT, role: "butler" }]);
      await hookOf(REAL, "SessionEnd", organizer);
      await hookOf(NEXT, "UserPromptSubmit", butler, { prompt: "捌いて" });
      expect(await listSessions(dir, CONTAINER)).toMatchObject([{ sessionId: NEXT, role: "butler", working: true }]);
      expect((await listMessages(dir)).map((one) => one.session_id)).toEqual([NEXT]);
    } finally {
      process.kill(pid, "SIGKILL");
    }
  });

  it("前の版の hook がセッションファイルを書いた会話は、中継の見分けが付かなくても出し続ける", async () => {
    await hookOf(REAL, "SessionStart", realEnv());
    const env = { CLAUDE_PID: String(process.pid), CLAUDE_CODE_ENTRYPOINT: "cli" };
    await hookOf(REAL, "UserPromptSubmit", env, { prompt: "続けて" });
    expect(await listSessions(dir, CONTAINER)).toMatchObject([{ sessionId: REAL, working: true }]);
  });
});

describe("hook-install・hook-uninstall", () => {
  let script: string;
  beforeEach(async () => {
    script = join(home, "nd-runtime.mjs");
    await writeFile(script, "// bundle\n");
  });
  const read = async (): Promise<string> => await readFile(settings, "utf8");

  it("入れて外すと settings.json が元の文字列に戻り、入れている間もほかの hook と設定は変わらない。2 回入れても 1 つだけ", async () => {
    const other = { type: "command", command: "echo other" };
    const value = { model: "opus", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [other] }], SessionStart: [{ hooks: [other] }] }, env: { A: "1" } };
    for (const before of [JSON.stringify(value, null, 2) + "\n", JSON.stringify(value, null, "\t"), JSON.stringify({ model: "opus" }, null, 4)]) {
      await writeFile(settings, before);
      await chmod(settings, 0o640);
      expect((await run("hook-install", { script })).code).toBe(0);
      const once = await read();
      expect((await run("hook-install", { script })).code).toBe(0);
      expect(await read()).toBe(once);
      const own = { hooks: [{ type: "command", command: `/usr/bin/node ${join(state, "nd-runtime.mjs")} hook`, timeout: 10 }] };
      const question = { matcher: "AskUserQuestion", ...own };
      const wait = { hooks: [{ type: "command", command: `${own.hooks[0]!.command} wait`, timeout: 86_400, asyncRewake: true }] };
      const original = JSON.parse(before) as { hooks?: typeof value.hooks };
      expect(JSON.parse(once)).toEqual({
        ...original,
        hooks: { ...original.hooks, SessionStart: [...(original.hooks?.SessionStart ?? []), own, wait], SessionEnd: [own], PermissionRequest: [{ ...question, hooks: [{ ...own.hooks[0], timeout: 86_400 }] }], PostToolUse: [question],
          PreToolUse: [...(original.hooks?.PreToolUse ?? []), { matcher: "Write|Edit|MultiEdit|NotebookEdit", ...own }, { matcher: "Bash", hooks: [{ ...own.hooks[0], if: "Bash(git *)" }] }], PostToolUseFailure: [{ matcher: "Bash", ...own }],
          PostToolBatch: [own], UserPromptSubmit: [own, wait], Stop: [wait], Interrupt: [own], StopFailure: [own] },
        statusLine: { type: "command", command: `/usr/bin/node ${join(state, "nd-runtime.mjs")} statusline` },
      });
      expect((await run("hook-uninstall", { script })).code).toBe(0);
      expect(await read()).toBe(before);
      expect((await lstat(settings)).mode & 0o777).toBe(0o640);
    }
  });

  it("セッションのコンテナだけで、許可の確かめを外したモードの受け入れの画面を出さない（#1126）", async () => {
    await writeFile(settings, JSON.stringify({ skipDangerousModePermissionPrompt: false }));
    expect((await run("hook-install", { script })).code).toBe(0);
    expect(JSON.parse(await read())).toMatchObject({ skipDangerousModePermissionPrompt: false });
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    await mkdir(join(relayRoot, id));
    await writeFile(join(home, ".config", "nd-relay", "container-id"), `${id}\n`);
    for (const before of [{}, { skipDangerousModePermissionPrompt: false }]) {
      await writeFile(settings, JSON.stringify(before));
      expect((await run("hook-install", { script })).code).toBe(0);
      expect(JSON.parse(await read())).toMatchObject({ skipDangerousModePermissionPrompt: true });
    }
  });

  it("セッションのコンテナでは、空いている間の自動要約を止める。利用者が書いた値は変えない（#810）", async () => {
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    await mkdir(join(relayRoot, id));
    await writeFile(join(home, ".config", "nd-relay", "container-id"), `${id}\n`);
    for (const [before, after] of [[{ model: "opus" }, false], [{ idleCompaction: true }, true], [{ idleCompaction: false }, false]] as const) {
      await writeFile(settings, JSON.stringify(before));
      expect((await run("hook-install", { script })).code).toBe(0);
      const once = await read();
      expect(JSON.parse(once)).toMatchObject({ ...before, idleCompaction: after });
      expect((await run("hook-install", { script })).code).toBe(0);
      expect(await read()).toBe(once);
    }
  });

  it("Homebrew の形ではリンクの側のパスを書き、古いパスの hook がある settings.json で打ち直すと hook が 1 つだけになる", async () => {
    const { cellarNode, bin, link } = await homebrewNode(home);
    expect((await run("hook-install", { script, execPath: cellarNode })).out.join("\n")).toContain("もう一度実行してください");
    expect(await read()).toContain(cellarNode);
    const again = await run("hook-install", { script, execPath: cellarNode, env: { PATH: bin } });
    expect(again.code).toBe(0);
    expect(again.out.join("\n")).not.toContain("もう一度実行してください");
    const hook = { type: "command", command: `${link} ${join(state, "nd-runtime.mjs")} hook`, timeout: 10 };
    const own = [{ hooks: [hook] }];
    const wait = [{ hooks: [{ ...hook, command: `${hook.command} wait`, timeout: 86_400, asyncRewake: true }] }];
    const matcher = "AskUserQuestion";
    expect(JSON.parse(await read())).toEqual({
      hooks: {
        SessionStart: [...own, ...wait],
        SessionEnd: own,
        PermissionRequest: [{ matcher, hooks: [{ ...hook, timeout: 86_400 }] }],
        PreToolUse: [{ matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [hook] }, { matcher: "Bash", hooks: [{ ...hook, if: "Bash(git *)" }] }],
        PostToolUse: [{ matcher, hooks: [hook] }],
        PostToolUseFailure: [{ matcher: "Bash", hooks: [hook] }],
        PostToolBatch: own,
        UserPromptSubmit: [...own, ...wait],
        Stop: wait,
        Interrupt: own,
        StopFailure: own,
      },
      statusLine: { type: "command", command: `${link} ${join(state, "nd-runtime.mjs")} statusline` },
    });
  });

  it("利用者の statusLine があれば、入れても外しても変えず、フロントに出ないことを知らせる", async () => {
    const statusLine = { type: "command", command: "bash ~/.claude/my-statusline.sh", padding: 0 };
    await writeFile(settings, JSON.stringify({ statusLine }));
    const installed = await run("hook-install", { script });
    expect(installed.out.join("\n")).toContain("statusLine は既に設定されている");
    const value = JSON.parse(await read()) as Record<string, unknown>;
    expect(value["statusLine"]).toEqual(statusLine);
    expect(value["hooks"]).toBeDefined();
    expect((await run("hook-uninstall", { script })).code).toBe(0);
    expect(JSON.parse(await read())).toEqual({ statusLine });
  });

  describe("NDF の既定の表示があるとき（#831）", () => {
    const NDF = { type: "command", command: "bash ~/.claude/ndf-statusline.sh", refreshInterval: 5 };
    const statusLine = async (): Promise<unknown> => (JSON.parse(await read()) as Record<string, unknown>)["statusLine"];
    const wrapped = (): string => `/usr/bin/node ${join(state, "nd-runtime.mjs")} statusline ${NDF.command}`;

    it("nd ランタイムから NDF の表示を呼ぶ形に包み、何度入れても 1 重で、外すと元の文字列に戻る", async () => {
      const before = JSON.stringify({ statusLine: NDF, model: "opus" }, null, 2) + "\n";
      await writeFile(settings, before);
      for (let i = 0; i < 2; i++) {
        const installed = await run("hook-install", { script });
        expect([installed.code, installed.out.join("\n").includes("statusLine は既に設定されている")]).toEqual([0, false]);
        expect(await statusLine()).toEqual({ ...NDF, command: wrapped() });
      }
      expect((await run("hook-uninstall", { script })).code).toBe(0);
      expect(await read()).toBe(before);
    });

    it("後から NDF が再描画の間隔を足しても、nd ランタイムの設定が残り、外すとその間隔のまま NDF の表示に戻る", async () => {
      await writeFile(settings, JSON.stringify({ statusLine: { type: "command", command: NDF.command } }));
      await run("hook-install", { script });
      // NDF は、コマンドに `ndf-statusline.sh` があれば自分の表示と見なし、コマンドを変えずに間隔だけを足す（settings.py の `ensure`）
      const value = JSON.parse(await read()) as { statusLine: { command: string } };
      expect(value.statusLine.command).toContain("ndf-statusline.sh");
      await writeFile(settings, JSON.stringify({ ...value, statusLine: { ...value.statusLine, refreshInterval: 5 } }));
      await run("hook-install", { script });
      expect(await statusLine()).toEqual({ ...NDF, command: wrapped() });
      await run("hook-uninstall", { script });
      expect(await statusLine()).toEqual(NDF);
    });

    it("利用者が NDF の表示に手を加えたものは、利用者の設定として変えない", async () => {
      const mine = { type: "command", command: `${NDF.command} | cut -c1-80` };
      await writeFile(settings, JSON.stringify({ statusLine: mine }));
      expect((await run("hook-install", { script })).out.join("\n")).toContain("statusLine は既に設定されている");
      expect(await statusLine()).toEqual(mine);
    });
  });

  it("settings.json が無ければ作り、外すと無い状態に戻る。hook が呼ぶ配布物を状態ディレクトリへ写す", async () => {
    expect((await run("hook-install", { script })).code).toBe(0);
    expect(await readFile(join(state, "nd-runtime.mjs"), "utf8")).toBe("// bundle\n");
    expect((await run("hook-uninstall", { script })).code).toBe(0);
    await expect(lstat(settings)).rejects.toThrow();
  });

  it("settings.json がリンクなら、リンクを残して指す先を書き換える", async () => {
    const target = join(home, "dotfiles.json");
    await writeFile(target, "{}\n");
    await symlink(target, settings);
    expect((await run("hook-install", { script })).code).toBe(0);
    expect((await lstat(settings)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toContain("SessionStart");
  });

  it("読めない形の settings.json は変えずに終了コード 1", async () => {
    for (const broken of ["{", "[]", '{"hooks":[]}', '{"hooks":{"SessionStart":{}}}']) {
      await writeFile(settings, broken);
      expect((await run("hook-install", { script })).code).toBe(1);
      expect((await run("hook-uninstall", { script })).code).toBe(1);
      expect(await read()).toBe(broken);
    }
  });

  it("PC で hook-install を打つと、何も変えずに終了コード 1 で断り、コンテナの中で打つものだと案内する", async () => {
    await outsideContainer();
    await writeFile(settings, '{"model":"opus"}');
    const result = await run("hook-install", { script });
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("セッションのコンテナの中で");
    expect(await read()).toBe('{"model":"opus"}');
    await expect(lstat(state)).rejects.toThrow();
  });

  it("PC で hook-uninstall を打つと、この PC の写しを呼ぶ hook だけを外し、コンテナ用の hook は残す", async () => {
    await outsideContainer();
    const groups = (runtime: string) => [{ hooks: [{ type: "command", command: `/usr/bin/node ${runtime} hook`, timeout: 10 }] }];
    const ofContainer = groups("/home/dev/.local/state/nd-runtime/nd-runtime.mjs");
    await writeFile(settings, JSON.stringify({ hooks: { SessionStart: [...ofContainer, ...groups(join(state, "nd-runtime.mjs"))] } }));
    expect((await run("hook-uninstall", { script })).code).toBe(0);
    expect(JSON.parse(await read())).toEqual({ hooks: { SessionStart: ofContainer } });
  });

  it("開発コンテナの外で root なら止める", async () => {
    await outsideContainer();
    expect((await run("hook-install", { script, uid: 0 })).code).toBe(2);
  });
});
