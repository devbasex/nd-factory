import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sessionSecrets } from "@nd-factory/contracts/machine-endpoint";
import { WRAPPER_ID_PATTERN } from "@nd-factory/contracts/rows/local";
import { secretShapeIn } from "@nd-factory/contracts/secret-shapes";
import { settingRefusalOf } from "@nd-factory/contracts/setting-refusals";
import { z } from "zod";
import { createCommandRunner } from "./command.ts";
import { commitContents } from "./commit-contents.ts";
import { SECRETS_DIR } from "./development-api.ts";
import { heldValuesIn } from "./held-secrets.ts";
import { SHELL_TOOL } from "./hook-settings.ts";
import { isErrno } from "./state.ts";

// 設定の口の hook（docs/nd-factory/mission-setting-plans.md の「口の案内と、秘密を書くのを止める hook」）。
// コマンドがログインや環境変数の不足で失敗したら使う口を知らせ（PostToolUseFailure）、秘密の値をファイルかコミットに書く前に止める（PreToolUse）。
// 見つけた値は、返す文にもログにも出さない。中で失敗したら投げ、呼ぶ側（hook.ts）が何も止めずに通す

export const toolHookInput = z.object({
  session_id: z.string().regex(WRAPPER_ID_PATTERN),
  hook_event_name: z.enum(["PreToolUse", "PostToolUseFailure"]),
  tool_name: z.string(),
  tool_input: z.record(z.string(), z.unknown()),
  cwd: z.string().optional(),
  // 失敗したコマンドの終了コードと、標準出力と標準エラー
  error: z.string().optional(),
});
export type ToolHookInput = z.infer<typeof toolHookInput>;

/** `relay` は会話の印を置く共有ディレクトリ。`isWorker` は、設定の案を出せない会話（ワーカー）か */
type At = { readonly relay: string; readonly env: NodeJS.ProcessEnv; readonly isWorker: boolean };

/** hook の標準出力。することが無ければ null */
export const settingsHookOutput = async (input: ToolHookInput, at: At): Promise<string | null> => (input.hook_event_name === "PreToolUse" ? await guardOutput(input, at) : await guideOutput(input, at));

// ---- 口の案内 ----

const SETTINGS_GUIDE = "使う値がこのセッションにあるかを nd-settings show で確認してください。";
const PLAN_GUIDE = "無ければ、nd-settings plan --file <案の JSON> で登録の案（secret_entry）を出してください。書き方は nd-settings --help にあります。";
const LOGIN_GUIDE = "GitHub と Claude のログインは、フロントの「設定 > アカウント > NDF の認証」で行います。";
const LOGIN_ASK = "利用者に、そこを開いてログインするよう頼んでください。";
/** ワーカーが、自分で使えない口の代わりにすること */
const WORKER_ASK = settingRefusalOf("role_read_only").next;

/** 失敗の種類。`patterns` は、そのコマンドが出す決まった文。上から見て、初めに当たったものにする（GitHub とクラウドの文にも「環境変数」が出るため） */
const FAILURES = [
  {
    kind: "github_login",
    what: "GitHub へのログインが無いか、切れています。",
    guide: LOGIN_GUIDE,
    next: LOGIN_ASK,
    patterns: [/gh auth (?:login|refresh)/, /could not read (?:Username|Password) for 'https:\/\/[^']*github\.com/, /Authentication failed for 'https:\/\/[^']*github\.com/, /HTTP 401: Bad credentials/, /git@github\.com: Permission denied/],
  },
  {
    kind: "claude_login",
    what: "Claude へのログインが無いか、切れています。",
    guide: LOGIN_GUIDE,
    next: LOGIN_ASK,
    patterns: [/Please run \/login/, /claude (?:auth login|setup-token)/],
  },
  {
    kind: "cloud_login",
    what: "クラウドへのログインが切れています。",
    guide: SETTINGS_GUIDE,
    next: PLAN_GUIDE,
    patterns: [/aws sso login/, /Error loading SSO Token/, /SSO session [^\n]*expired/, /Token has expired and refresh failed/, /\bExpiredToken(?:Exception)?\b/, /gcloud auth (?:application-default )?login/, /Reauthentication (?:failed|required)/, /\baz login\b/],
  },
  {
    kind: "credentials_missing",
    what: "認証情報が見つかりません。",
    guide: SETTINGS_GUIDE,
    next: PLAN_GUIDE,
    patterns: [/Unable to locate credentials/, /NoCredentialsError/, /NoCredentialProviders/, /Could not load credentials from any providers/, /CredentialsProviderError/, /default credentials were not found/i, /Could not automatically determine credentials/],
  },
  {
    kind: "env_missing",
    what: "環境変数がありません。",
    guide: SETTINGS_GUIDE,
    next: PLAN_GUIDE,
    // 名前は大文字だけにし、シェルのスクリプトの中の変数の書き間違いには当てない
    patterns: [/\b[A-Z][A-Z0-9_]+: (?:unbound variable|parameter (?:null or )?not set)/, /KeyError: '[A-Z][A-Z0-9]*_[A-Z0-9_]+'/, /environment variables? [^\n]*(?:not set|not defined|is missing|(?:is|are) required)/i, /missing (?:required )?environment variable/i],
  },
] as const satisfies readonly { kind: string; what: string; guide: string; next: string; patterns: readonly RegExp[] }[];

async function guideOutput(input: ToolHookInput, { relay, isWorker }: At): Promise<string | null> {
  const output = input.error ?? "";
  const failure = input.tool_name === SHELL_TOOL ? FAILURES.find(({ patterns }) => patterns.some((pattern) => pattern.test(output))) : undefined;
  if (failure === undefined || !(await isFirst(relay, input.session_id, failure.kind))) return null;
  const text = `nd-factory: ${failure.what}${failure.guide}${isWorker ? `足りなければ、${WORKER_ASK}。` : failure.next}`;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: text } });
}

/**
 * この会話で、この種類の案内が初めてか。初めてなら印を残す。並んで失敗したコマンドの hook が同時に来ても、印を作れた 1 つだけが真になる。
 * 止めて続けた会話でも前の案内は残っているので、印は会話の終わりに消さない（セッションの共有ディレクトリと一緒に消える）
 */
async function isFirst(relay: string, sessionId: string, kind: string): Promise<boolean> {
  const dir = join(relay, "settings-guides");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(join(dir, `${sessionId}.${kind}`), "", { mode: 0o600, flag: "wx" });
    return true;
  } catch (error) {
    if (isErrno(error, "EEXIST")) return false;
    throw error;
  }
}

// ---- 秘密を書くのを止める ----

/** これより短い値は、ほかの文字とぶつかるので照らさない */
const VALUE_MIN_LENGTH = 8;
/** 秘密の形のうち、テストの作り物でよく書かれるもの。渡した値か預けた値と同じなら、値の一致で止まる */
const COMMON_FAKES = ["jwt", "url_with_credentials"];

type Known = { readonly value: string; readonly label: string };

/** このセッションへ渡した値と、預けた値 */
async function knownValues(env: NodeJS.ProcessEnv): Promise<readonly Known[]> {
  const dir = env["ND_SECRETS"] ?? SECRETS_DIR;
  const text = await readFile(join(dir, "secrets.json"), "utf8").catch((error: unknown) => {
    // 渡したシークレットが無いセッション
    if (isErrno(error, "ENOENT")) return "[]";
    throw error;
  });
  const given = sessionSecrets.parse(JSON.parse(text)).map(({ name, value }) => ({ value, label: `このセッションへ渡したシークレット ${name} の値` }));
  const held = (await heldValuesIn(dir)).map((value) => ({ value, label: "nd-settings hold で預けた値" }));
  // ファイルの末尾の改行の有無だけの違いは、同じ値とみなす
  return [...given, ...held].map(({ value, label }) => ({ value: value.trim(), label })).filter(({ value }) => value.length >= VALUE_MIN_LENGTH);
}

/** 文の中の秘密の値の呼び名。値は返さない。無ければ null */
function secretIn(text: string, known: readonly Known[]): string | null {
  const same = known.find(({ value }) => text.includes(value));
  if (same !== undefined) return same.label;
  const shape = secretShapeIn(text, COMMON_FAKES);
  return shape === null ? null : `秘密の形（${shape.name}）に当たる文字列`;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");
const editsOf = z.array(z.object({ new_string: z.string() })).catch([]);

/** ファイルを書く・直すツールが書く中身。Write は content、Edit は new_string、NotebookEdit は new_source、MultiEdit は edits に持つ */
const writtenText = (input: Readonly<Record<string, unknown>>): string =>
  [textOf(input["content"]), textOf(input["new_string"]), textOf(input["new_source"]), ...editsOf.parse(input["edits"]).map((edit) => edit.new_string)].join("\n");

/** 書こうとしている中身と、その場所。見るものが無ければ空 */
async function contentsOf({ tool_name, tool_input, cwd }: ToolHookInput, env: NodeJS.ProcessEnv): Promise<readonly { path: string; text: string }[]> {
  if (tool_name !== SHELL_TOOL) return [{ path: textOf(tool_input["file_path"]) || textOf(tool_input["notebook_path"]), text: writtenText(tool_input) }];
  const command = textOf(tool_input["command"]);
  const contents = await commitContents(command, cwd ?? process.cwd(), createCommandRunner("git", env));
  // コミットの文と、同じコマンドの中でファイルへ書く中身は、コマンドの文にある
  return contents === null ? [] : [{ path: "打とうとしたコマンド", text: command }, ...contents];
}

async function guardOutput(input: ToolHookInput, { env, isWorker }: At): Promise<string | null> {
  const contents = await contentsOf(input, env);
  if (contents.length === 0) return null;
  const known = await knownValues(env);
  for (const { path, text } of contents) {
    const secret = secretIn(text, known);
    if (secret === null) continue;
    const place = secretIn(path, known) === null ? path : "名前に秘密の値を含むファイル";
    return JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name, permissionDecision: "deny", permissionDecisionReason: stopText(place, secret, isWorker) } });
  }
  return null;
}

const stopText = (place: string, secret: string, isWorker: boolean): string =>
  [
    `nd-factory: 秘密の値を${place === "" ? "" : `「${place}」に`}書こうとしているので止めました。見つけたもの: ${secret}。`,
    "- 値は書かず、環境変数かファイルから読む形にしてください。既に書いたファイルからは値を除き、git add をやり直してください。",
    isWorker
      ? `- 新しいシークレットの登録が要るなら、ここからは案を出せません。${WORKER_ASK}。質問にも値は書かないでください。`
      : "- 新しいシークレットなら、nd-settings hold --name <シークレットの名前> -- <値を標準出力に出すコマンド> で預け、出た held と held_bytes を入れた登録の案（secret_entry）を nd-settings plan --file <案の JSON> で出してください。",
    '- テストに使う作り物の値なら、"ghp_" + "example" のように文字列を分けて書いてください。',
  ].join("\n");
