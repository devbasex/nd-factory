import { mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { HOST_CONTAINER_ID, placeContainerId, WRAPPER_ID_PATTERN } from "@nd-factory/contracts/rows/local";
import { createClock } from "@nd-factory/core/clock";
import { z } from "zod";
import { RELAY_ROOT } from "./collect.ts";
import { isRegistered, readTextOrNull, RUNTIME_FILE, sha256OfFile, sha256OfFileOrNull, shellQuote, stableNodePath } from "./install.ts";
import type { Io } from "./io.ts";
import { closeSessionMessages, startWork, waitForMessage } from "./messages.ts";
import { closeQuestion, closeSessionQuestions, waitForAnswer } from "./questions.ts";
import { processStart, type SessionProcess } from "./processes.ts";
import { isSkipped, parseSessionFile, workingPath } from "./sessions.ts";
import { isErrno, readState, stateDir, writeFileAtomic } from "./state.ts";

// Claude Code の hook から呼ばれ、送る会話をセッションファイルで nd ランタイムへ知らせる部分（SessionStart・SessionEnd）と、
// 問いに画面の答えを渡す部分（PermissionRequest・PostToolUse。questions.ts）と、止まっている会話に画面の文を渡す部分（裏で待つ `hook wait` と
// UserPromptSubmit。messages.ts）と、その hook を利用者の settings.json に入れる・外すコマンド。会話ログは開かない

const HOOK_TIMEOUT_SECONDS = 10;
const QUESTION_TOOL = "AskUserQuestion";
/** 画面からの答えと文を待つ hook の時間切れ（秒） */
const WAIT_TIMEOUT_SECONDS = 86_400;
type HookEntry = { matcher?: string; timeout: number; wait?: true };
const SHORT: HookEntry = { timeout: HOOK_TIMEOUT_SECONDS };
/** 会話を止めずに裏で待ち、終了コード 2 で文を渡す（asyncRewake）。作業が終わった所（起動・作業の終わり・Esc）で待ち始める */
const WAIT: HookEntry = { timeout: WAIT_TIMEOUT_SECONDS, wait: true };
/** 入れる hook。PermissionRequest は、端末に問いを出したまま画面の答えを待つので、長く待てるようにする */
const HOOKS: Readonly<Record<string, readonly HookEntry[]>> = {
  SessionStart: [SHORT, WAIT],
  SessionEnd: [SHORT],
  PermissionRequest: [{ matcher: QUESTION_TOOL, timeout: WAIT_TIMEOUT_SECONDS }],
  PostToolUse: [{ matcher: QUESTION_TOOL, timeout: HOOK_TIMEOUT_SECONDS }],
  UserPromptSubmit: [SHORT],
  Stop: [WAIT],
  Interrupt: [WAIT],
};
const HOOK_EVENTS = Object.keys(HOOKS);
/** この環境変数が空でなければ、その Claude Code の会話を送らない（セッションファイルに `relay: false` を書く） */
const NO_RELAY_ENV = "ND_RUNTIME_NO_RELAY";
/** nd ランタイムが入れた hook のコマンドの見分け方（`hookCommandLine` の形） */
const OWN_COMMAND = /nd-runtime\.mjs'? hook(?: wait)?$/;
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
  z.object({
    session_id: sessionId,
    hook_event_name: z.enum(["UserPromptSubmit", "Stop", "Interrupt"]),
    background_tasks: z.array(z.unknown()).optional(),
  }),
]);

/**
 * hook の本体。標準入力の JSON から、始まった会話のセッションファイルを書き、終わった会話のものを消す（nd ランタイムは、消えたら残りを送り切る）。
 * 会話を止めないよう、何が起きても 0 を返す。標準出力は Claude Code が読むので、画面の答えを渡すときのほかは何も出さない。
 * `wait` なら裏で画面の文を待ち、来たら標準エラーに出して 2 を返す（Claude Code が会話へ渡す）。`startedMs` は、このプロセスが始まった時刻
 */
export async function hookCommand(io: Io, relayRoot: string = RELAY_ROOT, signal?: AbortSignal, opts: { wait?: boolean; startedMs?: number } = {}): Promise<number> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of io.stdin) chunks.push(Buffer.from(chunk));
    const input = hookInputSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    const container = await containerPlace(io.home, relayRoot);
    // 常駐サービスと同じ状態ディレクトリを使うよう、環境変数でなく、この写しの置き場から決める
    const relay = container?.dir ?? join(dirname(io.scriptPath), "relay");
    const noRelay = (io.env[NO_RELAY_ENV] ?? "") !== "";
    if ("tool_name" in input) {
      if (input.hook_event_name === "PostToolUse") await closeQuestion(relay, input.session_id, input.tool_input, input.tool_response);
      else if (!noRelay) {
        const answered = await waitForAnswer(relay, input.session_id, input.tool_input, createClock().epochMs(), signal);
        if (answered !== null) io.out(answered);
      }
      return 0;
    }
    // 会話の圧縮でも SessionStart が来る。始まりの時刻を変えない
    if ("source" in input && input.source === "compact") return 0;
    const startedMs = opts.startedMs ?? createClock().epochMs();
    // 待つ hook があると、対話でない起動（`claude -p`）は終わらなくなる
    const receives = !noRelay && io.env[ENTRYPOINT_ENV] === INTERACTIVE_ENTRYPOINT;
    if (opts.wait === true) {
      if (input.hook_event_name === "Stop" || input.hook_event_name === "Interrupt") await endWorking(relay, input.session_id, startedMs);
      // 裏の作業が残る間は、その終わりで会話が続くので、まだ渡さない
      if (!receives || ("background_tasks" in input && (input.background_tasks ?? []).length > 0)) return 0;
      const text = await waitForMessage(relay, input.session_id, startedMs, signal);
      if (text === null) return 0;
      io.err(text);
      return 2;
    }
    if (!("transcript_path" in input)) {
      if (input.hook_event_name !== "UserPromptSubmit") return 0;
      if (receives) await startWork(relay, input.session_id, startedMs);
      if (!noRelay) await startWorking(relay, input.session_id, startedMs, io.env);
      return 0;
    }

    const sessions = join(relay, "sessions");
    const path = join(sessions, `${input.session_id}.json`);
    if (input.hook_event_name === "SessionEnd") {
      await rm(path, { force: true });
      await rm(workingPath(relay, input.session_id), { force: true });
      await closeSessionQuestions(relay, input.session_id);
      await closeSessionMessages(relay, input.session_id);
      return 0;
    }
    const configDir = io.env.CLAUDE_CONFIG_DIR;
    const containerId = container?.id ?? HOST_CONTAINER_ID;
    const claude = await claudeProcess(io.env);
    const file = {
      session_id: input.session_id,
      name: basename(input.cwd ?? ""),
      role: "organizer",
      started_at: createClock().iso(),
      container_id: containerId,
      // 収集コンテナは、ボリュームの中の実パスでないと読めない
      transcript_path: await resolveExisting(input.transcript_path),
      ...(configDir === undefined || configDir === "" ? {} : { config_dir: configDir }),
      ...(noRelay ? { relay: false } : {}),
      ...(claude === null ? {} : { process: claude }),
    };
    if (isSkipped(parseSessionFile(file, input.session_id, containerId))) throw new Error("セッションファイルの形が合わない");
    await mkdir(sessions, { recursive: true, mode: 0o700 });
    // 落ちた会話を続けたときに、前の作業の印を残さない
    await rm(workingPath(relay, input.session_id), { force: true });
    await writeFileAtomic(path, JSON.stringify(file), 0o600);
  } catch {
    // 例外の文には入力の一部が入り得るので出さない
    io.err("nd ランタイム: この会話を画面と連携するファイルを読み書きできませんでした");
  }
  return 0;
}

/** この hook を呼んだ Claude Code のプロセス。分からなければ null（会話の状態を「分からない」として出す） */
async function claudeProcess(env: NodeJS.ProcessEnv): Promise<SessionProcess | null> {
  const pid = Number(env[PID_ENV]);
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  const started = await processStart(pid).catch(() => null);
  return started === null ? null : { pid, started };
}

/** 作業が始まった印を置く。セッションファイルのプロセスが今のものと違えば（前の版の hook が書いた、など）直す */
async function startWorking(relay: string, id: string, startedMs: number, env: NodeJS.ProcessEnv): Promise<void> {
  const path = join(relay, "sessions", `${id}.json`);
  const text = await readTextOrNull(path);
  if (text === null) return;
  await writeFileAtomic(workingPath(relay, id), String(startedMs), 0o600);
  const file = JSON.parse(text) as Json;
  const claude = await claudeProcess(env);
  if (claude !== null && JSON.stringify(file["process"]) !== JSON.stringify(claude)) await writeFileAtomic(path, JSON.stringify({ ...file, process: claude }), 0o600);
}

/** 作業の印を消す。この hook の起動が遅れ、その間に次の作業が始まっていれば残す */
async function endWorking(relay: string, id: string, startedMs: number): Promise<void> {
  const path = workingPath(relay, id);
  if (Number((await readTextOrNull(path)) ?? 0) <= startedMs) await rm(path, { force: true });
}

/** 設置の手順を済ませた開発コンテナの中なら、そのコンテナの ID と共有ディレクトリ。ほかは null */
export async function containerPlace(home: string, relayRoot: string): Promise<{ id: string; dir: string } | null> {
  const id = (await readTextOrNull(join(home, ".config", "nd-relay", "container-id")))?.trim();
  if (!placeContainerId.safeParse(id).success || id === undefined) return null;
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

type Json = Record<string, unknown>;
type HookGroup = { hooks: unknown[] };

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isGroup = (value: unknown): value is HookGroup => isObject(value) && Array.isArray(value["hooks"]);
const isOwnHook = (value: unknown): boolean => isObject(value) && typeof value["command"] === "string" && OWN_COMMAND.test(value["command"]);

/** 設定から nd ランタイムの hook だけを除く。除いて空になった入れ物も消し、ほかの hook と設定は変えない */
function withoutHook(settings: Json): Json {
  const hooks = settings["hooks"];
  if (!isObject(hooks)) return settings;
  const next = { ...hooks };
  let removed = false;
  for (const event of HOOK_EVENTS) {
    const groups = next[event];
    if (!Array.isArray(groups) || !groups.some((group) => isGroup(group) && group.hooks.some(isOwnHook))) continue;
    removed = true;
    const kept = groups.flatMap((group: unknown) => {
      if (!isGroup(group) || !group.hooks.some(isOwnHook)) return [group];
      const others = group.hooks.filter((hook) => !isOwnHook(hook));
      return others.length === 0 ? [] : [{ ...group, hooks: others }];
    });
    if (kept.length === 0) delete next[event];
    else next[event] = kept;
  }
  if (!removed) return settings;
  if (Object.keys(next).length > 0) return { ...settings, hooks: next };
  const { hooks: _emptied, ...rest } = settings;
  return rest;
}

function withHook(settings: Json, command: string): Json {
  const base = withoutHook(settings);
  const hooks: Json = { ...(base["hooks"] as Json | undefined) };
  for (const event of HOOK_EVENTS) {
    const own = (HOOKS[event] ?? []).map(({ timeout, wait, ...group }) => ({
      ...group,
      hooks: [wait === true ? { type: "command", command: `${command} wait`, timeout, asyncRewake: true } : { type: "command", command, timeout }],
    }));
    hooks[event] = [...((hooks[event] as unknown[] | undefined) ?? []), ...own];
  }
  return { ...base, hooks };
}

type SettingsFile = { path: string; text: string | null; value: Json };

/** 利用者の settings.json（`CLAUDE_CONFIG_DIR`、無ければ `~/.claude` の下）を読む。直せない形なら、案内を出して null */
async function readSettings(io: Io): Promise<SettingsFile | null> {
  const configDir = io.env.CLAUDE_CONFIG_DIR;
  const written = join(configDir === undefined || configDir === "" ? join(io.home, ".claude") : configDir, "settings.json");
  const text = await readTextOrNull(written);
  if (text === null) return { path: written, text, value: {} };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const hooks = isObject(value) ? (value["hooks"] ?? {}) : null;
  if (!isObject(value) || !isObject(hooks) || HOOK_EVENTS.some((event) => hooks[event] !== undefined && !Array.isArray(hooks[event]))) {
    io.err(`設定のファイルの形が読めないので、何も変更していません: ${written}`);
    return null;
  }
  // リンクのときは、リンクを残して指す先を書き換える
  return { path: await realpath(written), text, value };
}

/** 字下げ・末尾の改行・権限を元のファイルに合わせて書く。元が無ければ 0600 で作る */
async function writeSettings(file: SettingsFile, value: Json): Promise<void> {
  const text = file.text ?? "\n";
  const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? "  ";
  const mode = file.text === null ? 0o600 : (await stat(file.path)).mode & 0o777;
  await mkdir(dirname(file.path), { recursive: true });
  await writeFileAtomic(file.path, JSON.stringify(value, null, indent) + (text.endsWith("\n") ? "\n" : ""), mode);
}

/** hook を利用者の settings.json に入れる。何度打っても 1 つだけになる */
export async function hookInstallCommand(io: Io): Promise<number> {
  const file = await readSettings(io);
  if (file === null) return 1;
  const dir = stateDir(io.platform, io.env, io.home);
  const runtime = join(dir, RUNTIME_FILE);
  if ((await sha256OfFile(io.scriptPath)) !== (await sha256OfFileOrNull(runtime))) {
    // 常駐サービスが使う写しは、起こし直しまで行う install だけが置き換える
    if (isRegistered(await readState(dir))) {
      io.err("先に同じ nd-runtime.mjs で install を実行してください");
      return 1;
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(runtime, await readFile(io.scriptPath), 0o600);
  }
  await writeSettings(file, withHook(file.value, `${shellQuote(await stableNodePath(io))} ${shellQuote(runtime)} hook`));
  io.out(`Claude Code の hook をインストールしました: ${file.path}`);
  io.out(`これから始める会話を画面へ送り、画面からメッセージを送信することと、Claude Code の質問に回答することができます。送らない会話は ${NO_RELAY_ENV}=1 を付けて claude を起動してください。アンインストールするには hook-uninstall を実行します`);
  return 0;
}

/** 入れた hook だけを利用者の settings.json から外す */
export async function hookUninstallCommand(io: Io): Promise<number> {
  const file = await readSettings(io);
  if (file === null) return 1;
  const value = withoutHook(file.value);
  if (value === file.value) {
    io.out("Claude Code の hook はインストールされていません。やることはありません");
    return 0;
  }
  // 残るものが無ければ、hook を入れたときに作ったファイルなので消す
  if (Object.keys(value).length === 0) await rm(file.path);
  else await writeSettings(file, value);
  io.out(`Claude Code の hook をアンインストールしました: ${file.path}`);
  return 0;
}
