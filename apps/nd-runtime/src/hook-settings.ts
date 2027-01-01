import { lstat, mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { Io } from "./io.ts";
import { readTextOrNull, writeFileAtomic } from "./state.ts";

// Claude Code の settings.json に、nd ランタイムを呼ぶ hook と statusLine を入れる・外す部分。入れるのはコンテナの中だけで、PC では前の版が入れたものを外す。
// ほかの hook と設定は変えない。statusLine は 1 つしか持てないので、利用者かリポジトリが決めたものがあれば入れない。NDF が自動で入れた表示は、nd ランタイムから呼ぶ形に包む

const HOOK_TIMEOUT_SECONDS = 10;
export const QUESTION_TOOL = "AskUserQuestion";
export const SHELL_TOOL = "Bash";
/** ファイルを書く・直すツール */
const WRITE_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
/** フロントからの答えと文を待つ hook の時間切れ（秒） */
const WAIT_TIMEOUT_SECONDS = 86_400;
/** `condition` は、ツールの引数で絞る Claude Code の `if`。hook の起動に 1 秒前後かかるので、関わらないコマンドでは動かさない */
type HookEntry = { matcher?: string; condition?: string; timeout: number; wait?: true };
const SHORT: HookEntry = { timeout: HOOK_TIMEOUT_SECONDS };
/**
 * 会話を止めずに裏で待ち、終了コード 2 で文を渡す（asyncRewake）。Interrupt の hook が 2 で終わっても Claude Code は会話を起こさず、文を捨てる（#841）。
 * Esc で止めた後と、応答が誤りで切れた後の文は、作業の始まり（UserPromptSubmit）から控えている hook が渡す
 */
const WAIT: HookEntry = { timeout: WAIT_TIMEOUT_SECONDS, wait: true };
/** 入れる hook。PermissionRequest は、端末に問いを出したままフロントの答えを待つので、長く待てるようにする */
const HOOKS: Readonly<Record<string, readonly HookEntry[]>> = {
  SessionStart: [SHORT, WAIT],
  SessionEnd: [SHORT],
  PermissionRequest: [{ matcher: QUESTION_TOOL, timeout: WAIT_TIMEOUT_SECONDS }],
  // 秘密の値を、ファイルかコミットに書く前に止める（settings-hooks.ts）。複合のコマンドの中の git にも当たる
  PreToolUse: [{ matcher: WRITE_TOOLS.join("|"), timeout: HOOK_TIMEOUT_SECONDS }, { matcher: SHELL_TOOL, condition: `${SHELL_TOOL}(git *)`, timeout: HOOK_TIMEOUT_SECONDS }],
  PostToolUse: [{ matcher: QUESTION_TOOL, timeout: HOOK_TIMEOUT_SECONDS }],
  // ログインや環境変数の不足で失敗したコマンドに、使う口を知らせる（settings-hooks.ts）
  PostToolUseFailure: [{ matcher: SHELL_TOOL, timeout: HOOK_TIMEOUT_SECONDS }],
  // 応答の途中の文を渡す。ツールごとに並んで呼ばれる PostToolUse と違い、ひとまとまりに 1 回だけ呼ばれる
  PostToolBatch: [SHORT],
  UserPromptSubmit: [SHORT, WAIT],
  Stop: [WAIT],
  Interrupt: [SHORT],
  // 応答が API の誤りで切れると、Stop の代わりに呼ばれる。無いと、作業の途中の印が残り、文を待つ hook もいなくなる（#3308）
  StopFailure: [SHORT],
};
const HOOK_EVENTS = Object.keys(HOOKS);

type Json = Record<string, unknown>;
type HookGroup = { hooks: unknown[] };

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isGroup = (value: unknown): value is HookGroup => isObject(value) && Array.isArray(value["hooks"]);

/** hook か statusLine のコマンドが、外すものか */
export type OwnCommand = (command: string) => boolean;
/** statusLine が無いときに NDF が会話の始まりに入れるコマンド（NDF の `domains/statusline/settings.py` の `NDF_COMMAND`）。利用者が手を加えたものと分けるため、全体が同じときだけ当てる */
const NDF_DISPLAY = "bash ~/.claude/ndf-statusline.sh";
/**
 * NDF の表示を包んだ statusLine の、`runtimeCall` の後。`~` を開くのはシェルなので、引用符で囲まない。
 * NDF は `ndf-statusline.sh` を含むコマンドを自分の表示と見なすので、整え直すときもこのコマンドを残す
 */
const WRAPPED_DISPLAY = `statusline ${NDF_DISPLAY}`;
/** nd ランタイムが入れるコマンドの、`runtimeCall` の後 */
const OWN_CALLS = ["hook", "hook wait", "statusline", WRAPPED_DISPLAY];
/** nd ランタイムが入れた hook と statusLine のコマンド（`runtimeCall` の後に続く形）。どの写しを呼ぶかは見ない */
export const anyRuntimeHook: OwnCommand = (command) => OWN_CALLS.some((name) => command.endsWith(`nd-runtime.mjs ${name}`) || command.endsWith(`nd-runtime.mjs' ${name}`));
/** 写し `runtime` を呼ぶ hook だけ。`~/.claude` をコンテナと共有している人の、コンテナ用の hook は当たらない */
export const hookCalling = (runtime: string): OwnCommand => {
  const call = ` ${shellQuote(runtime)}`;
  return (command) => OWN_CALLS.some((name) => command.endsWith(`${call} ${name}`));
};
/** 写し `runtime` を呼ぶコマンドの、`hook`・`statusline` の前まで */
export const runtimeCall = (nodePath: string, runtime: string): string => `${shellQuote(nodePath)} ${shellQuote(runtime)}`;

/** `isOwn` の statusLine を入れる前の値。NDF の表示を包んだものなら NDF の表示に戻し、nd ランタイムだけのものなら undefined。ほかは渡した値のまま */
function statusLineBefore(statusLine: unknown, isOwn: OwnCommand): unknown {
  if (!isObject(statusLine) || typeof statusLine["command"] !== "string" || !isOwn(statusLine["command"])) return statusLine;
  return statusLine["command"].endsWith(` ${WRAPPED_DISPLAY}`) ? { ...statusLine, command: NDF_DISPLAY } : undefined;
}

/** 設定から `isOwn` の hook と statusLine だけを除き、包んだ NDF の表示は元に戻す。除くものが無ければ渡した値をそのまま返す。除いて空になった入れ物も消し、ほかの hook と設定は変えない */
function withoutHook(all: Json, isOwn: OwnCommand): Json {
  const isOwnHook = (value: unknown): boolean => isObject(value) && typeof value["command"] === "string" && isOwn(value["command"]);
  const { statusLine, ...others } = all;
  const before = statusLineBefore(statusLine, isOwn);
  const settings = before === statusLine ? all : before === undefined ? others : { ...all, statusLine: before };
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
  const base = withoutHook(settings, anyRuntimeHook);
  const hooks: Json = { ...(base["hooks"] as Json | undefined) };
  for (const event of HOOK_EVENTS) {
    const own = (HOOKS[event] ?? []).map(({ timeout, wait, condition, ...group }) => ({
      ...group,
      hooks: [wait === true ? { type: "command", command: `${command} wait`, timeout, asyncRewake: true } : { type: "command", ...(condition === undefined ? {} : { if: condition }), command, timeout }],
    }));
    hooks[event] = [...((hooks[event] as unknown[] | undefined) ?? []), ...own];
  }
  return { ...base, hooks };
}

/** hook と、利用者の statusLine が無ければ statusLine も入れる。NDF の表示は包み、再描画の間隔などの項目を残す */
function withHookAndStatusLine(settings: Json, call: string): Json {
  const base = withHook(settings, `${call} hook`);
  if (hasOtherStatusLine(settings)) return base;
  const display = base["statusLine"];
  return { ...base, statusLine: isObject(display) ? { ...display, command: `${call} ${WRAPPED_DISPLAY}` } : { type: "command", command: `${call} statusline` } };
}

/**
 * 入れる hook だけを持つ設定のファイルの中身（開発コンテナの `managed-settings.d` に置く）。
 * そこの設定は利用者の settings.json より優先されるので、利用者の statusLine を隠さないよう、statusLine は入れない
 */
export const hookSettingsText = (command: string): string => `${JSON.stringify(withHook({}, command), null, 2)}\n`;

/** 利用者かリポジトリが決めた statusLine があるか。NDF が自動で入れた表示は数えない */
function hasOtherStatusLine(settings: Json): boolean {
  const before = statusLineBefore(settings["statusLine"], anyRuntimeHook);
  return before !== undefined && !(isObject(before) && before["command"] === NDF_DISPLAY);
}

type SettingsFile = { path: string; text: string | null; value: Json; linked: boolean };

/** Claude Code の既定の設定のディレクトリ */
const defaultConfigDir = (home: string): string => join(home, ".claude");

/** 利用者が使っている settings.json（`CLAUDE_CONFIG_DIR`、無ければ `~/.claude` の下）のパス */
export function currentSettingsPath(io: Io): string {
  const configDir = io.env.CLAUDE_CONFIG_DIR;
  return join(configDir === undefined || configDir === "" ? defaultConfigDir(io.home) : configDir, "settings.json");
}

/** settings.json を読む。直せない形なら、案内を出して null */
async function readSettings(written: string, io: Io): Promise<SettingsFile | null> {
  const text = await readTextOrNull(written);
  if (text === null) return { path: written, text, value: {}, linked: false };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const hooks = isObject(value) ? (value["hooks"] ?? {}) : null;
  if (!isObject(value) || !isObject(hooks) || HOOK_EVENTS.some((event) => hooks[event] !== undefined && !Array.isArray(hooks[event]))) {
    io.err(`設定のファイルの形が読めないので、変更していません: ${written}`);
    return null;
  }
  // リンクのときは、リンクを残して指す先を書き換える
  return { path: await realpath(written), text, value, linked: (await lstat(written)).isSymbolicLink() };
}

/** 字下げ・末尾の改行・権限を元のファイルに合わせて書く。元が無ければ 0600 で作る */
async function writeSettings(file: SettingsFile, value: Json): Promise<void> {
  const text = file.text ?? "\n";
  const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? "  ";
  const mode = file.text === null ? 0o600 : (await stat(file.path)).mode & 0o777;
  const next = JSON.stringify(value, null, indent) + (text.endsWith("\n") ? "\n" : "");
  // 動いている Claude Code は変更を見て設定を読み直すので、同じ中身では書かない
  if (next === file.text) return;
  await mkdir(dirname(file.path), { recursive: true });
  await writeFileAtomic(file.path, next, mode);
}

/**
 * 空いている間の自動要約を止める値。要約は利用者の指示と決定を落としうるので、引継ぎ文書に残す中継（ndf relay）の切り替えを先に起こす（#810）。
 * 通常の自動要約は、中継が間に合わないときのために残す。既に値があれば変えない
 */
const withoutIdleCompaction = (settings: Json): Json => ({ idleCompaction: false, ...settings });

/**
 * 許可の確かめを外したモード（bypassPermissions）の受け入れの画面を出さない値。既定の選択が「No, exit」なので、出ると会話が始まらない（#1126）。
 * セッションはいつもこのモードで起動するので、既にある値によらず入れる
 */
const withBypassAccepted = ({ skipDangerousModePermissionPrompt: _before, ...settings }: Json): Json => ({ skipDangerousModePermissionPrompt: true, ...settings });

/**
 * hook と statusLine を settings.json に入れる。何度打っても 1 つだけになる。読めない形なら null。返す `statusLine` は、利用者の statusLine があって入れなかったときだけ偽。
 * `ownContainer` は nd ランタイムが作ったセッションのコンテナの設定か。利用者の開発コンテナでは、hook と statusLine のほかは足さない
 */
export async function prepareHook(written: string, ownContainer: boolean, io: Io): Promise<((call: string) => Promise<{ path: string; statusLine: boolean }>) | null> {
  const file = await readSettings(written, io);
  if (file === null) return null;
  return async (call) => {
    const settings = withHookAndStatusLine(file.value, call);
    await writeSettings(file, ownContainer ? withBypassAccepted(withoutIdleCompaction(settings)) : settings);
    return { path: file.path, statusLine: !hasOtherStatusLine(file.value) };
  };
}

/** settings.json から `isOwn` の hook と statusLine だけを外し、包んだ NDF の表示は元に戻す。外したファイルのパスを返す。外すものが無ければ `none`、読めない形なら `unreadable` */
export async function removeHook(written: string, isOwn: OwnCommand, io: Io): Promise<{ removed: string } | "none" | "unreadable"> {
  const file = await readSettings(written, io);
  if (file === null) return "unreadable";
  const value = withoutHook(file.value, isOwn);
  if (value === file.value) return "none";
  // 残るものが無ければ、hook を入れたときに作ったファイルなので消す。リンクなら、指す先を失わせない
  if (Object.keys(value).length === 0 && !file.linked) await rm(file.path);
  else await writeSettings(file, value);
  return { removed: file.path };
}

/**
 * PC の Claude Code の設定のうち、写し `runtime` を呼ぶ hook がある settings.json のパス（指す先が同じものは 1 つにする）。
 * 見るのは、既定の `~/.claude`・打ったときの `CLAUDE_CONFIG_DIR` と `NDF_SHARED_CONFIG_DIR`・それぞれの下の NDF のアカウント・`extraDirs`。
 * 読めない設定は、パスを知らせて飛ばす
 */
export async function settingsWithHook(io: Io, runtime: string, extraDirs: readonly string[]): Promise<string[]> {
  const isOwn = hookCalling(runtime);
  const roots = [defaultConfigDir(io.home), io.env.CLAUDE_CONFIG_DIR, io.env.NDF_SHARED_CONFIG_DIR].filter((dir): dir is string => dir !== undefined && isAbsolute(dir));
  const dirs = [...roots, ...extraDirs];
  for (const root of roots) {
    const accounts = join(root, "ndf", "accounts");
    dirs.push(...(await readdir(accounts).catch(() => [])).map((name) => join(accounts, name)));
  }
  const seen = new Set<string>();
  const found: string[] = [];
  for (const dir of dirs) {
    const written = join(dir, "settings.json");
    const real = await realpath(written).catch(() => null);
    if (real === null || seen.has(real)) continue;
    seen.add(real);
    try {
      const file = await readSettings(written, io);
      if (file !== null && withoutHook(file.value, isOwn) !== file.value) found.push(written);
    } catch {
      io.err(`設定のファイルを読めないので、変更していません: ${written}`);
    }
  }
  return found;
}

export function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}
