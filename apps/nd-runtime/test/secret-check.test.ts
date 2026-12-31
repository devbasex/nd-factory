import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SECRET_TOOLS } from "@nd-factory/contracts/secret-tools";
import { CHECK_TIMEOUT_MS, ndSecretCheckCommand } from "../src/secret-check.ts";

// コンテナの中の `nd-secret-check <ツールの ID>`（docs/nd-factory/mission-scenario-checks.md の「種類ごとの案内と接続の確認」の表）。
// 作り物のサーバーと CLI は、応答とエラー出力にいつも値を入れて返す。出力に値が出れば、どのテストも落ちる

const VALUE = "example-token-value-0001";
const TEAM = "T0EXAMPLE1";

let root: string;
let servers: Server[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-secret-check-test-"));
  servers = [];
});
afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  await rm(root, { recursive: true, force: true });
});

/** コマンドを打つ。出力に値が無いことを、いつも確かめる */
async function check(args: readonly string[], env: NodeJS.ProcessEnv, deps: { fetch?: typeof fetch; timeoutMs?: number } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await ndSecretCheckCommand(args, { env, out: (line) => void out.push(line), err: (line) => void err.push(line) }, deps);
  expect(JSON.stringify([out, err])).not.toContain(VALUE);
  if (code !== 0) return { code, err };
  expect(err).toEqual([]);
  expect(out).toHaveLength(1);
  return { code, ...(JSON.parse(out[0] ?? "") as { result: string; detail: string | null }) };
}

async function serve(answer: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ origin: string; requests: { method: string; path: string; headers: IncomingMessage["headers"] }[] }> {
  const requests: { method: string; path: string; headers: IncomingMessage["headers"] }[] = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers });
    answer(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

/** 宛先の頭だけを作り物のサーバーに替える fetch。どこへ送ろうとしたかを覚える */
function rerouted(origin: string) {
  const targets: string[] = [];
  const doFetch: typeof fetch = async (input) => {
    const request = input as Request;
    targets.push(`${request.method} ${request.url}`);
    const { pathname, search } = new URL(request.url);
    return await fetch(new Request(`${origin}${pathname}${search}`, request));
  };
  return { doFetch, targets };
}

const HTTP: Readonly<Record<string, { env: NodeJS.ProcessEnv; request: string; header: readonly [string, string] }>> = {
  openai: { env: { OPENAI_API_KEY: VALUE }, request: "GET https://api.openai.com/v1/models", header: ["authorization", `Bearer ${VALUE}`] },
  gemini: { env: { GEMINI_API_KEY: VALUE }, request: "GET https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", header: ["x-goog-api-key", VALUE] },
  context7: { env: { CONTEXT7_API_KEY: VALUE }, request: "GET https://context7.com/api/v2/libs/search?libraryName=react&query=hooks", header: ["authorization", `Bearer ${VALUE}`] },
  devin: { env: { DEVIN_API_KEY: VALUE }, request: "GET https://api.devin.ai/v3/self", header: ["authorization", `Bearer ${VALUE}`] },
  slack: { env: { SLACK_BOT_TOKEN: VALUE, SLACK_TEAM_ID: TEAM }, request: "POST https://slack.com/api/auth.test", header: ["authorization", `Bearer ${VALUE}`] },
  redash: { env: { REDASH_URL: "https://redash.example.com/", REDASH_API_KEY: VALUE }, request: "GET https://redash.example.com/api/queries?page_size=1", header: ["authorization", `Key ${VALUE}`] },
  redmine: { env: { REDMINE_URL: "https://redmine.example.com/sub", REDMINE_API_KEY: VALUE }, request: "GET https://redmine.example.com/sub/users/current.json", header: ["x-redmine-api-key", VALUE] },
};
const slack = (body: object): string => JSON.stringify({ ...body, echo: VALUE });

describe("HTTP で確かめる種類", () => {
  it.each([
    ["openai", 200, VALUE, "connected", null],
    ["openai", 401, `Incorrect API key provided: ${VALUE}`, "wrong_value", "401"],
    ["openai", 403, VALUE, "forbidden", "403"],
    ["gemini", 200, VALUE, "connected", null],
    ["gemini", 400, `API_KEY_INVALID ${VALUE}`, "wrong_value", "API_KEY_INVALID"],
    ["gemini", 400, `INVALID_ARGUMENT ${VALUE}`, "unverified", "unclassified"],
    ["gemini", 403, VALUE, "forbidden", "403"],
    ["context7", 200, VALUE, "connected", null],
    ["context7", 401, VALUE, "wrong_value", "401"],
    ["context7", 403, VALUE, "forbidden", "403"],
    ["devin", 200, VALUE, "connected", null],
    ["devin", 401, VALUE, "unverified", "401"],
    ["devin", 403, VALUE, "unverified", "403"],
    ["slack", 200, slack({ ok: true, team_id: TEAM }), "connected", null],
    ["slack", 200, slack({ ok: true, team_id: "T0EXAMPLE2" }), "wrong_value", "other_workspace"],
    ["slack", 200, slack({ ok: false, error: "invalid_auth" }), "wrong_value", "invalid_auth"],
    ["slack", 200, slack({ ok: false, error: "token_expired" }), "expired", "token_expired"],
    ["slack", 200, slack({ ok: false, error: "token_revoked" }), "expired", "token_revoked"],
    ["slack", 200, slack({ ok: false, error: "account_inactive" }), "expired", "account_inactive"],
    ["slack", 200, slack({ ok: false, error: VALUE }), "unverified", "unclassified"],
    ["slack", 200, VALUE, "unverified", "unclassified"],
    ["redash", 200, VALUE, "connected", null],
    ["redash", 401, VALUE, "unverified", "401"],
    ["redash", 403, VALUE, "unverified", "403"],
    ["redash", 404, VALUE, "unverified", "404"],
    ["redmine", 200, VALUE, "connected", null],
    ["redmine", 401, VALUE, "wrong_value", "401"],
    ["redmine", 403, VALUE, "forbidden", "403"],
    // どの種類にも共通の見分け方
    ["openai", 429, VALUE, "busy", "429"],
    ["openai", 503, VALUE, "busy", "5xx"],
    ["openai", 418, VALUE, "unverified", "unclassified"],
  ])("%s に %i が返ると、決めた要求を 1 回だけ送り、%s から %s に分ける（%s）", async (tool, status, body, result, detail) => {
    const spec = HTTP[tool]!;
    const { origin, requests } = await serve((_req, res) => void res.writeHead(status).end(body));
    const { doFetch, targets } = rerouted(origin);
    expect(await check([tool], spec.env, { fetch: doFetch })).toEqual({ code: 0, result, detail });
    expect(targets).toEqual([spec.request]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers[spec.header[0]]).toBe(spec.header[1]);
  });

  it.each(Object.keys(HTTP))("%s が別の宛先への転送を返しても、その宛先へは送らない", async (tool) => {
    const elsewhere = await serve((_req, res) => void res.writeHead(200).end(VALUE));
    const { origin } = await serve((_req, res) => void res.writeHead(307, { location: `${elsewhere.origin}/${VALUE}` }).end());
    expect(await check([tool], HTTP[tool]!.env, { fetch: rerouted(origin).doFetch })).toEqual({ code: 0, result: "unverified", detail: "3xx" });
    expect(elsewhere.requests).toEqual([]);
  });

  it.each([
    ["redash", "REDASH_URL", "REDASH_API_KEY"],
    ["redmine", "REDMINE_URL", "REDMINE_API_KEY"],
  ])("%s に登録した URL が https:// でなければ、送らない", async (tool, url, key) => {
    const { origin, requests } = await serve((_req, res) => void res.writeHead(200).end());
    expect(await check([tool], { [url]: origin, [key]: VALUE })).toEqual({ code: 0, result: "unverified", detail: "not_https" });
    expect(await check([tool], { [url]: VALUE, [key]: VALUE })).toEqual({ code: 0, result: "unverified", detail: "bad_value" });
    expect(requests).toEqual([]);
  });

  it("相手が答えなければ、10 秒で打ち切って「届かない」とし、やり直さない", async () => {
    expect(CHECK_TIMEOUT_MS).toBe(10_000);
    const { origin, requests } = await serve(() => undefined);
    expect(await check(["openai"], HTTP["openai"]!.env, { fetch: rerouted(origin).doFetch, timeoutMs: 200 })).toEqual({ code: 0, result: "unreachable", detail: "timeout" });
    expect(requests).toHaveLength(1);
  });

  it("つながらなければ「届かない」とする", async () => {
    const refused: typeof fetch = async () => await Promise.reject(new TypeError(`fetch failed ${VALUE}`));
    expect(await check(["openai"], HTTP["openai"]!.env, { fetch: refused })).toEqual({ code: 0, result: "unreachable", detail: "network" });
  });

  it("値の要る名前が 1 つでも無ければ、送らずに未確認とする", async () => {
    const { doFetch, targets } = rerouted("http://127.0.0.1:1");
    for (const [tool, env] of [["openai", {}], ["redash", { REDASH_API_KEY: VALUE }]] as const) expect(await check([tool], env, { fetch: doFetch })).toEqual({ code: 0, result: "unverified", detail: "no_value" });
    expect(targets).toEqual([]);
  });

  it("名前を変えて登録した値は、その名前から読む。値が 2 つ以上のツールでは、どの値かが決まらないので未確認とする", async () => {
    const { origin, requests } = await serve((_req, res) => void res.writeHead(200).end());
    const { doFetch } = rerouted(origin);
    expect(await check(["openai"], { OPENAI_API_KEY: "example-other", ACME_KEY: VALUE, ND_SECRET_CHECK_NAME: "ACME_KEY" }, { fetch: doFetch })).toMatchObject({ result: "connected" });
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${VALUE}`);
    expect(await check(["slack"], { ...HTTP["slack"]!.env, ACME_KEY: VALUE, ND_SECRET_CHECK_NAME: "ACME_KEY" }, { fetch: doFetch })).toEqual({ code: 0, result: "unverified", detail: "no_value" });
    expect(requests).toHaveLength(1);
  });
});

// ---- コマンド ----

const AWS_CONFIG = `[sso-session acme]\nsso_start_url = https://acme.example.com/start\n# ${VALUE}\n`;
const FILES: Readonly<Record<string, string>> = {
  aws: `${AWS_CONFIG}[profile dev]\nsso_session = acme\n`,
  npmrc: `registry=https://npm.example.com/\n//npm.example.com/:_authToken=${VALUE}\n//npm.example.com/:email=ops@example.com\n`,
  file: VALUE,
};

/** 作り物の CLI を PATH の頭に置く。受けた引数を控え、`env` に挙げた環境変数の中身も控え、出力に値と `text` を出して `code` で終わる */
async function fakeCli(command: string, code: number, text: string) {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const script = `#!/bin/sh\nprintf '%s\\n' "$*" >> '${root}/args'\nenv > '${root}/env'\n[ -z "$npm_config_userconfig" ] || cat "$npm_config_userconfig" > '${root}/userconfig'\necho '${VALUE}'\necho '${VALUE} ${text}' >&2\nexit ${code}\n`;
  await writeFile(join(bin, command), script);
  await chmod(join(bin, command), 0o755);
}
async function cliEnv(tool: string): Promise<NodeJS.ProcessEnv> {
  const file = async (name: string): Promise<string> => {
    await writeFile(join(root, name), FILES[name] ?? "");
    return join(root, name);
  };
  const path = { PATH: [join(root, "bin"), process.env["PATH"]].join(delimiter) };
  switch (tool) {
    case "aws_sso":
      return { ...path, AWS_CONFIG_FILE: await file("aws") };
    case "gcp_adc":
      return { ...path, GOOGLE_APPLICATION_CREDENTIALS: await file("file") };
    case "gcp_project":
      return { ...path, GOOGLE_CLOUD_PROJECT: "acme-example" };
    case "npm":
      return { ...path, NPM_TOKEN: VALUE, NPM_CONFIG_USERCONFIG: "/nonexistent" };
    case "npmrc":
      return { ...path, NPM_CONFIG_USERCONFIG: await file("npmrc") };
    case "ssh":
      return { ...path, SSH_PRIVATE_KEY_FILE: await file("file") };
    case "kubernetes":
      return { ...path, KUBECONFIG: await file("file") };
    default:
      return { ...path, DATABASE_URL: `postgresql://reader:${VALUE}@db.example.com:5433/acme?sslmode=require` };
  }
}
const readArgs = async (): Promise<string[]> => (await readFile(join(root, "args"), "utf8").catch(() => "")).split("\n").filter((line) => line !== "");

const CLI: Readonly<Record<string, readonly [command: string, args: () => string]>> = {
  aws_sso: ["aws", () => "sts get-caller-identity --profile dev"],
  gcp_adc: ["gcloud", () => "projects list --limit=1"],
  gcp_project: ["gcloud", () => "projects describe acme-example"],
  npm: ["npm", () => "whoami --registry https://registry.npmjs.org/"],
  npmrc: ["npm", () => "whoami --registry https://npm.example.com/"],
  ssh: ["ssh-keygen", () => `-y -P  -f ${root}/file`],
  kubernetes: ["kubectl", () => "auth whoami"],
  database: ["psql", () => "-X -w -c SELECT 1"],
};

describe("コマンドで確かめる種類", () => {
  it.each([
    ["aws_sso", 0, "", "connected", null],
    ["aws_sso", 253, "Unable to locate credentials", "login_required", "253"],
    ["aws_sso", 255, "Error loading SSO Token: Token for acme does not exist", "login_required", "Error loading SSO Token"],
    ["aws_sso", 254, "An error occurred (AccessDenied)", "forbidden", "254"],
    ["aws_sso", 255, "Could not connect to the endpoint URL", "unreachable", "Could not connect to the endpoint URL"],
    ["aws_sso", 1, "", "unverified", "unclassified"],
    ["gcp_adc", 0, "", "connected", null],
    ["gcp_adc", 1, "invalid_grant: Token has been expired or revoked.", "expired", "invalid_grant"],
    ["gcp_adc", 1, "PERMISSION_DENIED", "forbidden", "PERMISSION_DENIED"],
    ["gcp_adc", 1, "Max retries exceeded", "unreachable", "Max retries exceeded"],
    ["gcp_project", 0, "", "connected", null],
    ["gcp_project", 1, "does not have permission to access projects instance [acme-example] (or it may not exist)", "unverified", "it may not exist"],
    ["npm", 0, "", "connected", null],
    ["npm", 1, "npm error code E401", "wrong_value", "E401"],
    ["npm", 1, "npm error code E403", "forbidden", "E403"],
    ["npm", 1, "npm error code ENOTFOUND", "unreachable", "ENOTFOUND"],
    ["npm", 1, "npm error code E503", "busy", "E503"],
    ["npmrc", 0, "", "connected", null],
    ["npmrc", 1, "npm error code E401", "wrong_value", "E401"],
    ["npmrc", 1, "npm error code E404", "unverified", "E404"],
    ["ssh", 0, "", "unverified", "key_readable"],
    ["ssh", 255, "error in libcrypto", "wrong_value", "error in libcrypto"],
    ["ssh", 255, "incorrect passphrase supplied to decrypt private key", "unverified", "incorrect passphrase"],
    ["kubernetes", 0, "", "connected", null],
    ["kubernetes", 1, "error: You must be logged in to the server (Unauthorized)", "wrong_value", "Unauthorized"],
    ["kubernetes", 1, "Error from server (Forbidden)", "forbidden", "Forbidden"],
    ["kubernetes", 1, "Unable to connect to the server", "unreachable", "Unable to connect to the server"],
    ["database", 0, "", "connected", null],
    ["database", 2, "FATAL:  password authentication failed for user", "wrong_value", "authentication failed"],
    ["database", 2, 'FATAL:  database "acme" does not exist', "forbidden", "does not exist"],
    ["database", 2, "could not translate host name", "unreachable", "could not translate host name"],
  ])("%s が %i で終わると、決めたコマンドを 1 回だけ打ち、「%s」を %s に分ける（%s）", async (tool, code, text, result, detail) => {
    const [command, args] = CLI[tool]!;
    await fakeCli(command, code, text);
    expect(await check([tool], await cliEnv(tool))).toEqual({ code: 0, result, detail });
    expect(await readArgs()).toEqual([args()]);
    expect(args()).not.toContain(VALUE);
  });

  it.each(Object.keys(CLI))("%s の CLI が無ければ、未確認とする", async (tool) => {
    expect(await check([tool], { ...(await cliEnv(tool)), PATH: join(root, "empty") })).toEqual({ code: 0, result: "unverified", detail: "no_cli" });
  });

  it("コマンドが終わらなければ、打ち切って「届かない」とする", async () => {
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "kubectl"), "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    expect(await check(["kubernetes"], await cliEnv("kubernetes"), { timeoutMs: 200 })).toEqual({ code: 0, result: "unreachable", detail: "timeout" });
  });

  it("npm のトークンは、値を書かない一時の設定ファイルから、環境変数で読ませる", async () => {
    await fakeCli("npm", 0, "");
    await check(["npm"], await cliEnv("npm"));
    expect(await readFile(join(root, "userconfig"), "utf8")).toBe("//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n");
    expect(await readFile(join(root, "env"), "utf8")).not.toContain("/nonexistent");
  });

  it(".npmrc は、トークンのあるレジストリごとに打ち、1 つでも断られたらその結果にする", async () => {
    await fakeCli("npm", 0, "");
    const env = await cliEnv("npmrc");
    await writeFile(join(root, "npmrc"), `//a.example.com/:_authToken=${VALUE}\n//b.example.com/npm/:_authToken=${VALUE}\n//c.example.com/:username=acme\n`);
    await writeFile(join(root, "bin", "npm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${root}/args'\ncase "$*" in *b.example.com*) echo 'npm error code E401' >&2; exit 1 ;; esac\n`);
    expect(await check(["npmrc"], env)).toEqual({ code: 0, result: "wrong_value", detail: "E401" });
    expect((await readArgs()).sort()).toEqual(["whoami --registry https://a.example.com/", "whoami --registry https://b.example.com/npm/"]);
  });

  it.each([
    // `npm whoami` は、相手に尋ねずに username を返す
    ["パスワードの認証だけの .npmrc", "npmrc", `//npm.example.com/:username=acme\n//npm.example.com/:_password=${VALUE}\n`, "unverified", "no_value"],
    ["http:// のレジストリ", "npmrc", `registry = "http://npm.example.com/"\n//npm.example.com/:_authToken=${VALUE}\n`, "unverified", "not_https"],
    ["プロファイルの無い AWS の設定", "aws", AWS_CONFIG, "login_required", "no_profile"],
    ["プロファイルが 2 つの AWS の設定", "aws", `${AWS_CONFIG}[profile dev]\n[profile prod]\n`, "unverified", "many_profiles"],
  ])("%s では、コマンドを打たない", async (_label, name, text, result, detail) => {
    await fakeCli(name === "aws" ? "aws" : "npm", 0, "");
    const tool = name === "aws" ? "aws_sso" : "npmrc";
    const env = await cliEnv(tool);
    await writeFile(join(root, name), text);
    expect(await check([tool], env)).toEqual({ code: 0, result, detail });
    expect(await readArgs()).toEqual([]);
  });

  it("AWS のプロファイルが 2 つ以上なら、AWS_PROFILE で選んだものを使う", async () => {
    await fakeCli("aws", 0, "");
    const env = await cliEnv("aws_sso");
    await writeFile(join(root, "aws"), `${AWS_CONFIG}[profile dev]\n[profile prod]\n`);
    expect(await check(["aws_sso"], { ...env, AWS_PROFILE: "prod" })).toMatchObject({ result: "connected" });
    expect(await readArgs()).toEqual(["sts get-caller-identity --profile prod"]);
  });

  it("データベースには、URL を PG* の環境変数に分けて渡し、読み取りだけのトランザクションを既定にする。PostgreSQL のほかは打たない", async () => {
    await fakeCli("psql", 0, "");
    const env = await cliEnv("database");
    await check(["database"], { ...env, PGSERVICE: "acme-other" });
    const given = (await readFile(join(root, "env"), "utf8")).split("\n").filter((line) => line.startsWith("PG"));
    expect(given.sort()).toEqual(["PGDATABASE=acme", "PGHOST=db.example.com", "PGOPTIONS=-c default_transaction_read_only=on", `PGPASSWORD=${VALUE}`, "PGPORT=5433", "PGSSLMODE=require", "PGUSER=reader"]);
    expect(await check(["database"], { ...env, DATABASE_URL: `mysql://reader:${VALUE}@db.example.com/acme` })).toEqual({ code: 0, result: "unverified", detail: "not_postgresql" });
    expect(await readArgs()).toHaveLength(1);
  });

  it("プロジェクト ID がオプションに読める値なら、gcloud に渡さない", async () => {
    await fakeCli("gcloud", 0, "");
    expect(await check(["gcp_project"], { ...(await cliEnv("gcp_project")), GOOGLE_CLOUD_PROJECT: "--flags-file=/tmp/x" })).toEqual({ code: 0, result: "unverified", detail: "bad_value" });
    expect(await readArgs()).toEqual([]);
  });
});

it.each(["pypi", "packagist"])("%s は、確認の操作が無いので未確認とする", async (tool) => {
  expect(await check([tool], { UV_PUBLISH_TOKEN: VALUE, PACKAGIST_API_KEY: VALUE })).toEqual({ code: 0, result: "unverified", detail: "no_check" });
});

it("値を登録する種類は、どれもこのテストで打っている", () => {
  const registered = SECRET_TOOLS.flatMap((tool) => ("names" in tool ? [tool.id] : []));
  expect([...Object.keys(HTTP), ...Object.keys(CLI), "pypi", "packagist"].sort()).toEqual([...registered].sort());
});

it.each([[[]], [["github"]], [["aws_access_key"]], [[VALUE]], [["openai", VALUE]]])("引数の誤りは 2 で終わり、引数の中身を出さない（%#）", async (args) => {
  expect(await check(args, { OPENAI_API_KEY: VALUE })).toMatchObject({ code: 2 });
});
