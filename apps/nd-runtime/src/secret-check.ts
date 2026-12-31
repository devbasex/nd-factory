import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SecretCheckOrder } from "@nd-factory/contracts/machine-endpoint";
import { type SecretCheckResult, secretCheckResult } from "@nd-factory/contracts/rows/local";
import { type CheckFailure, type RegisteredTool, SECRET_TOOLS } from "@nd-factory/contracts/secret-tools";
import { z } from "zod";
import { type CommandResult, type CommandRunner, createCommandRunner } from "./command.ts";
import type { Io } from "./io.ts";
import { SCRIPT } from "./session-containers.ts";
import { SESSION_ENV } from "./session-shell.ts";

// シークレットの接続の確認（docs/nd-factory/mission-scenario-checks.md の「接続の確認」）。打つ操作と失敗の見分け方は packages/contracts/data/secret-tools.json が持つ。
// 相手の応答とコマンドの出力は、分類に使って捨てる。値も、値を含みうる例外の文も、出力とログに出さない

/** 打ち切るまで（ミリ秒）。コマンドの起動も含む */
export const CHECK_TIMEOUT_MS = 10_000;
/** 登録した名前がツールの決まった名前と違うときに、その名前を渡す環境変数。値は渡さない */
const NAME_ENV = "ND_SECRET_CHECK_NAME";

type HttpCheck = Extract<RegisteredTool["check"], { by: "http" }>;
type CliCheck = Extract<RegisteredTool["check"], { by: "cli" }>;
type Values = Readonly<Record<string, string | undefined>>;

/** 結果の種類と、そう分けた印。印は、下の語・HTTP の番号・secret-tools.json に書いた語か番号のどれか */
type CheckOutcome = { readonly result: SecretCheckResult; readonly detail: string | null };
type Word =
  | "no_check" // 確認の操作が無い種類
  | "no_value" // 値がこのセッションに無い
  | "no_cli"
  | "no_profile" // AWS のプロファイルがまだ無い
  | "many_profiles" // プロファイルが 2 つ以上あり、AWS_PROFILE で選んでいない
  | "bad_value" // 決まった形の値でない
  | "not_https"
  | "not_postgresql"
  | "other_workspace"
  | "key_readable" // 鍵として読めた。接続は未確認
  | "timeout"
  | "network"
  | "3xx"
  | "5xx"
  | "unclassified";
const outcome = (result: SecretCheckResult, detail: Word): CheckOutcome => ({ result, detail });
const CONNECTED: CheckOutcome = { result: "connected", detail: null };
const UNCLASSIFIED = outcome("unverified", "unclassified");

type CheckDeps = {
  readonly env: NodeJS.ProcessEnv;
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
};

/** secret-tools.json に書いた見分け方のうち、初めに合ったもの */
function matched(failures: readonly CheckFailure[], code: number, body: string): CheckOutcome | null {
  const rule = failures.find((one) => (one.code === undefined || one.code === code) && (one.text === undefined || body.includes(one.text)));
  return rule === undefined ? null : { result: rule.result, detail: rule.text ?? String(rule.code) };
}

/** `{名前}` を値に置き換える */
const filled = (template: string, values: Values): string => template.replaceAll(/\{(\w+)\}/g, (_all, name: string) => values[name] ?? "");

// ---- HTTP ----

const slackBody = z.looseObject({ ok: z.literal(true), team_id: z.string() });
/** 通ったかを、応答の本文で決めるもの。Slack は、失敗も 200 で返す。null は、失敗の見分け方に照らす */
const BODY_CHECKS: Readonly<Record<string, (body: string, values: Values) => CheckOutcome | null>> = {
  slack: (body, values) => {
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return UNCLASSIFIED;
    }
    const parsed = slackBody.safeParse(json);
    if (!parsed.success) return null;
    if (values["SLACK_TEAM_ID"] === undefined) return outcome("unverified", "no_value");
    return parsed.data.team_id === values["SLACK_TEAM_ID"] ? CONNECTED : outcome("wrong_value", "other_workspace");
  },
};

/** どの種類にも共通の見分け方（設計書の「接続できないとき」） */
function commonStatus(status: number): CheckOutcome {
  if (status === 429) return { result: "busy", detail: "429" };
  if (status >= 500) return outcome("busy", "5xx");
  return status >= 300 && status < 400 ? outcome("unverified", "3xx") : UNCLASSIFIED;
}

async function checkHttp(tool: RegisteredTool, check: HttpCheck, values: Values, deps: CheckDeps): Promise<CheckOutcome> {
  const secret = values[check.header.from];
  if (secret === undefined || [...check.url.matchAll(/\{(\w+)\}/g)].some(([, name]) => values[name as string] === undefined)) return outcome("unverified", "no_value");
  // 登録した URL の末尾の / は、あっても無くてもよい
  const url = filled(check.url, Object.fromEntries(Object.entries(values).map(([name, value]) => [name, value?.trim().replace(/\/+$/, "")])));
  if (!URL.canParse(url)) return outcome("unverified", "bad_value");
  if (new URL(url).protocol !== "https:") return outcome("unverified", "not_https");
  let request: Request;
  try {
    // 転送を追うと、値の付いた要求が登録した宛先のほかへ行く
    request = new Request(url, { method: check.method, headers: { [check.header.name]: `${check.header.prefix ?? ""}${secret.trim()}` }, redirect: "manual", signal: AbortSignal.timeout(deps.timeoutMs) });
  } catch {
    return outcome("unverified", "bad_value");
  }
  try {
    const response = await deps.fetch(request);
    const body = await response.text();
    const checked = response.status === 200 ? (BODY_CHECKS[tool.id] ?? (() => CONNECTED))(body, values) : null;
    return checked ?? matched(check.failures, response.status, body) ?? commonStatus(response.status);
  } catch {
    return outcome("unreachable", request.signal.aborted ? "timeout" : "network");
  }
}

// ---- コマンド ----

/** 打つコマンド 1 つ。`{名前}` に入れるものと、環境変数の足し引き（undefined は消す） */
type Invocation = { readonly args?: Values; readonly env?: Values };
type Prepared = readonly Invocation[] | CheckOutcome;

const cleared = (env: NodeJS.ProcessEnv, pattern: RegExp): Values => Object.fromEntries(Object.keys(env).flatMap((name) => (pattern.test(name) ? [[name, undefined]] : [])));

/** npm に、この設定ファイルだけを読ませる。やり直さず、ログのファイルを残さない */
const npmEnv = (env: NodeJS.ProcessEnv, userconfig: string): Values => ({ ...cleared(env, /^npm_config_/i), npm_config_userconfig: userconfig, npm_config_fetch_retries: "0", npm_config_logs_max: "0", npm_config_update_notifier: "false" });

async function prepareNpmrc(file: string, env: NodeJS.ProcessEnv): Promise<Prepared> {
  const lines = (await readFile(file, "utf8")).split(/\r?\n/).map((line) => line.trim());
  // `npm whoami` は、トークンでない認証（_auth・username）では、相手に尋ねずに手元の名前を返すので、確かめたことにならない
  const registries = lines.flatMap((line) => /^\/\/([^\s=]+?)\/?:_authToken\s*=/.exec(line)?.[1] ?? []);
  if (registries.length === 0) return outcome("unverified", "no_value");
  const settings = lines.map((line) => line.replaceAll(/["'\s]/g, "").replace(/\/$/, ""));
  if (registries.some((registry) => settings.some((line) => line.endsWith(`registry=http://${registry}`)))) return outcome("unverified", "not_https");
  return [...new Set(registries)].map((registry) => ({ args: { registry: `https://${registry}/` }, env: npmEnv(env, file) }));
}

async function prepareAws(file: string, env: NodeJS.ProcessEnv): Promise<Prepared> {
  const profiles = [...(await readFile(file, "utf8")).matchAll(/^\s*\[\s*(?:profile\s+([^\]]+?)|(default))\s*\]/gm)].map((found) => (found[1] ?? found[2] ?? "").replaceAll(/^["']|["']$/g, ""));
  const chosen = profiles.length > 1 ? profiles.find((profile) => profile === env["AWS_PROFILE"]) : profiles[0];
  // 開始 URL とリージョンだけの登録には、ログインしてアカウントとロールを選ぶまで、プロファイルが無い
  if (chosen === undefined) return profiles.length === 0 ? outcome("login_required", "no_profile") : outcome("unverified", "many_profiles");
  return [{ args: { profile: chosen }, env: { AWS_MAX_ATTEMPTS: "1", AWS_PAGER: "" } }];
}

/** URL の問い合わせの欄のうち、接続の守りと宛先に関わるもの */
const PG_PARAMS: Readonly<Record<string, string>> = { host: "PGHOST", port: "PGPORT", sslmode: "PGSSLMODE", sslrootcert: "PGSSLROOTCERT", channel_binding: "PGCHANNELBINDING" };

function prepareDatabase(value: string, env: NodeJS.ProcessEnv): Prepared {
  if (!/^postgres(?:ql)?:\/\//.test(value)) return outcome("unverified", "not_postgresql");
  if (!URL.canParse(value)) return outcome("unverified", "bad_value");
  const url = new URL(value);
  const parts = { PGHOST: url.hostname.replaceAll(/^\[|\]$/g, ""), PGPORT: url.port, PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: decodeURIComponent(url.pathname.slice(1)) };
  const params = Object.entries(PG_PARAMS).flatMap(([param, name]) => (url.searchParams.has(param) ? [[name, url.searchParams.get(param) ?? ""]] : []));
  return [{ env: { ...cleared(env, /^PG/), ...Object.fromEntries(Object.entries(parts).filter(([, part]) => part !== "")), ...Object.fromEntries(params), PGOPTIONS: "-c default_transaction_read_only=on" } }];
}

/** コマンドを打つ前の支度。書いていない種類は、値の環境変数だけで打てる。`scratch` は消してよい一時のディレクトリ */
const PREPARE: Readonly<Record<string, (value: string, deps: CheckDeps, scratch: string) => Promise<Prepared> | Prepared>> = {
  aws_sso: (file, { env }) => prepareAws(file, env),
  gcp_adc: (file) => [{ env: { CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: file, CLOUDSDK_AUTH_ACCESS_TOKEN_FILE: undefined } }],
  // コマンドの引数になるので、オプションに読める値は渡さない
  gcp_project: (project) => (/^[a-z0-9][a-z0-9.:-]*$/.test(project) ? [{}] : outcome("unverified", "bad_value")),
  npm: async (_value, { env }, scratch) => {
    const file = join(scratch, "npmrc");
    // 値は書かず、npm に環境変数を読ませる
    await writeFile(file, "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n");
    return [{ env: npmEnv(env, file) }];
  },
  npmrc: (file, { env }) => prepareNpmrc(file, env),
  database: (value, { env }) => prepareDatabase(value, env),
};

/** どのコマンドにも渡す環境変数。失敗の文を英語にし、gcloud に出力の写しをファイルへ残させず、入力も待たせない */
const CLI_ENV: Values = { LC_ALL: "C.UTF-8", LANGUAGE: "", CLOUDSDK_CORE_DISABLE_FILE_LOGGING: "1", CLOUDSDK_CORE_DISABLE_PROMPTS: "1" };

function failureOf(error: unknown): CheckOutcome {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (code === "ENOENT") return outcome("unverified", "no_cli");
  return code === "ABORT_ERR" || code === "ETIMEDOUT" || code === "EIDLE" ? outcome("unreachable", "timeout") : UNCLASSIFIED;
}

async function runCli(check: CliCheck, values: Values, { args = {}, env = {} }: Invocation, deps: CheckDeps, cwd: string): Promise<CheckOutcome> {
  let result: CommandResult;
  try {
    // 作業場所の設定（.npmrc など）を読ませないよう、一時のディレクトリで打つ。idleMs を渡すと、打ち切るときに子の子まで止まる
    result = await createCommandRunner(check.command, { ...deps.env, ...values, ...CLI_ENV, ...env })(
      check.args.map((arg) => filled(arg, { ...values, ...args })),
      { cwd, timeoutMs: deps.timeoutMs, idleMs: deps.timeoutMs },
    );
  } catch (error) {
    return failureOf(error);
  }
  if (result.code !== 0) return matched(check.failures, result.code, `${result.stderr}\n${result.stdout}`) ?? UNCLASSIFIED;
  return check.offline === true ? outcome("unverified", "key_readable") : CONNECTED;
}

async function checkCli(tool: RegisteredTool, check: CliCheck, values: Values, deps: CheckDeps): Promise<CheckOutcome> {
  const value = values[tool.names[0] as string];
  if (value === undefined) return outcome("unverified", "no_value");
  const scratch = await mkdtemp(join(tmpdir(), "nd-secret-check-"));
  try {
    const prepared = (await PREPARE[tool.id]?.(value, deps, scratch)) ?? [{}];
    if ("result" in prepared) return prepared;
    const outcomes = await Promise.all(prepared.map((one) => runCli(check, values, one, deps, scratch)));
    // 2 つ以上打ったら、すべて通ったときだけ接続できたとする。はっきりした失敗を、未確認より先に出す
    const failed = outcomes.filter(({ result }) => result !== "connected");
    return failed.find(({ result }) => result !== "unverified") ?? failed[0] ?? CONNECTED;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** ツールの決まった名前で引ける値。登録した名前を変えてあれば、値が 1 つのツールだけ、その名前から読む（2 つ以上なら、どの値かが決まらない） */
function valuesOf(tool: RegisteredTool, env: NodeJS.ProcessEnv): Values {
  const renamed = env[NAME_ENV];
  const isRenamed = renamed !== undefined && !tool.names.includes(renamed);
  if (isRenamed && tool.names.length > 1) return {};
  return Object.fromEntries(tool.names.map((name) => [name, env[isRenamed ? renamed : name] || undefined]));
}

/** 接続の確認を 1 回行う。やり直さない */
async function checkSecret(tool: RegisteredTool, deps: CheckDeps): Promise<CheckOutcome> {
  const { check } = tool;
  try {
    if (check.by === "none") return outcome("unverified", "no_check");
    const values = valuesOf(tool, deps.env);
    return check.by === "http" ? await checkHttp(tool, check, values, deps) : await checkCli(tool, check, values, deps);
  } catch {
    // 例外の文は値やファイルの中身を含みうるので、出さない
    return UNCLASSIFIED;
  }
}

const checkedTools: readonly RegisteredTool[] = SECRET_TOOLS.filter((tool): tool is RegisteredTool => "check" in tool);

const USAGE = `使い方: nd-secret-check <ツールの ID>
このセッションに渡されたシークレットで、相手のサービスにつながるかを、読むだけの操作 1 回で確かめる。値は引数に書かない。
結果の種類（result）と、そう分けた番号か語（detail）だけを JSON で出す。
ツールの ID: ${checkedTools.map(({ id }) => id).join(" ")}`;

/** `nd-secret-check <ツールの ID>`。終了コード: 0 結果を出した（つながらなかった結果も含む）・2 引数の誤り */
export async function ndSecretCheckCommand(args: readonly string[], io: Pick<Io, "env" | "out" | "err">, deps: Partial<Omit<CheckDeps, "env">> = {}): Promise<number> {
  const tool = args.length === 1 ? checkedTools.find(({ id }) => id === args[0]) : undefined;
  if (tool === undefined) {
    // 引数に値を書いた誤りでも、値を出さない
    io.err(USAGE);
    return 2;
  }
  // eslint-disable-next-line no-restricted-globals -- 1 回だけ送り、再送しない。横断の部品 callHttp は再送の方針と AWS の SDK を持つ
  const doFetch = deps.fetch ?? fetch;
  io.out(JSON.stringify(await checkSecret(tool, { env: io.env, fetch: doFetch, timeoutMs: deps.timeoutMs ?? CHECK_TIMEOUT_MS })));
  return 0;
}

// ---- nd ランタイムの側 ----

/** コンテナの中の打ち切りより長く待つ（ミリ秒）。入口の起動の分を足す */
const EXEC_TIMEOUT_MS = CHECK_TIMEOUT_MS + 20_000;
/** 入口の `nd-secret-check` と同じ手順を、渡したシークレットを読んだ環境で打つ。引数はツールの ID と登録した名前だけで、値は載らない */
const CHECK_SCRIPT = `${SESSION_ENV}export ${NAME_ENV}="$2"; exec ${SCRIPT.join(" ")} runtime nd-secret-check "$1"`;
const commandOutput = z.object({ result: secretCheckResult });

/** 依頼 1 つを、セッションのコンテナの中で 1 回打つ。`sh` はそのコンテナの `sh` の実行器。結果を読めなければ未確認とし、出力は捨てる */
export async function runSecretCheck(sh: CommandRunner, { tool, name }: Pick<SecretCheckOrder, "tool" | "name">): Promise<SecretCheckResult> {
  try {
    const { code, stdout } = await sh(["-c", CHECK_SCRIPT, "sh", tool, name], { timeoutMs: EXEC_TIMEOUT_MS });
    return code === 0 ? commandOutput.parse(JSON.parse(stdout)).result : "unverified";
  } catch {
    return "unverified";
  }
}
