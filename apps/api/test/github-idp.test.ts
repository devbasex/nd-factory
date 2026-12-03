import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { readGithubIdpConfig, type GithubIdpConfig } from "../src/modules/github-idp/config.ts";
import { jsonResponse, readParams, redirectResponse } from "../src/modules/github-idp/http.ts";
import { createGithubIdpHandler, discoveryDocument } from "../src/modules/github-idp/index.ts";
import type { CodeMarkPort, ExchangeResult, GithubIdpDeps, GithubPort, ReadResult, SignerPort } from "../src/modules/github-idp/ports.ts";

// GitHub・KMS の署名・印の行には触れない（ポートを差し替える）。値はすべて作り物

const NOW = Date.parse("2026-12-03T03:04:05.000Z");
const ISSUER = "https://api.example.com/idp/github";
const REDIRECT_URI = "https://login.example.com/oauth2/idpresponse";
const DISCOVERY = "/idp/github/.well-known/openid-configuration";

const keyArn = (slot: string): string => `arn:aws:kms:<region>:<account>:key/<${slot}>`;

const ENV = {
  GITHUB_IDP_ISSUER: ISSUER,
  GITHUB_CLIENT_ID: "acme-client",
  GITHUB_IDP_REDIRECT_URI: REDIRECT_URI,
  GITHUB_SIGNING_KEYS: JSON.stringify([{ slot: "a", key_arn: keyArn("a") }]),
  GITHUB_ACTIVE_SIGNING_KEY: "a",
  USERS_TABLE: "acme-users",
} as const;

const CONFIG: GithubIdpConfig = {
  issuer: ISSUER,
  clientId: "acme-client",
  redirectUri: REDIRECT_URI,
  signingKeys: [{ slot: "a", keyArn: keyArn("a") }],
  activeSlot: "a",
  usersTable: "acme-users",
};

const unused = async (): Promise<never> => {
  throw new Error("このテストでは呼ばない");
};
const unavailableExchange: ExchangeResult = { kind: "unavailable" };
const unavailableRead: ReadResult<never> = { kind: "unavailable" };
const github: GithubPort = {
  exchangeCode: async () => unavailableExchange,
  readUser: async () => unavailableRead,
  readPrimaryEmail: async () => unavailableRead,
};
const signer: SignerPort = { sign: unused, publicKey: unused };
const marks: CodeMarkPort = { markUsed: unused };

function setup(config: GithubIdpConfig | null = CONFIG) {
  const lines: string[] = [];
  let time = NOW;
  const deps: GithubIdpDeps = {
    config,
    github,
    signer,
    marks,
    // 読むたびに 7 ミリ秒進む（かかった時間の照合に使う）
    clock: createClock(() => (time += 7)),
    log: (context) => createLogger(context, (line) => lines.push(line)),
  };
  const handle = createGithubIdpHandler(deps);
  const call = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> =>
    (await handle(event, {} as Context)) as APIGatewayProxyStructuredResultV2;
  return { call, lines, logged: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

// 要求の値。どれもログに現れてはいけない
const REQUEST_VALUES = [
  "acme-code-value",
  "acme-state-value",
  "acme-secret-value",
  "acme-verifier-value",
  "acme-access-value",
  "acme-path-value",
];

function eventOf(method: string, path: string): APIGatewayProxyEventV2 {
  return {
    rawPath: path,
    rawQueryString: "code=acme-code-value&state=acme-state-value",
    headers: { authorization: "Bearer acme-access-value" },
    body: "code=acme-code-value&client_secret=acme-secret-value&code_verifier=acme-verifier-value",
    isBase64Encoded: false,
    requestContext: { requestId: "acme-request-1", http: { method, path } },
  } as unknown as APIGatewayProxyEventV2;
}

// 設定の読み取りで投げる設定（端点の中の失敗の代わり）。例外の文に要求の値の形の文字列を入れる
function throwingConfig(): GithubIdpConfig {
  return Object.defineProperty({ ...CONFIG }, "issuer", {
    get: (): string => {
      throw new Error("acme-secret-value");
    },
  });
}

describe("readGithubIdpConfig", () => {
  it("6 つの環境変数がそろえば設定を返す", () => {
    expect(readGithubIdpConfig(ENV)).toEqual(CONFIG);
  });

  it("枠が 2 つでも読み、署名に使う枠を持つ", () => {
    const keys = JSON.stringify([
      { slot: "a", key_arn: keyArn("a") },
      { slot: "b", key_arn: keyArn("b") },
    ]);
    const config = readGithubIdpConfig({ ...ENV, GITHUB_SIGNING_KEYS: keys, GITHUB_ACTIVE_SIGNING_KEY: "b" });
    expect(config?.signingKeys).toEqual([
      { slot: "a", keyArn: keyArn("a") },
      { slot: "b", keyArn: keyArn("b") },
    ]);
    expect(config?.activeSlot).toBe("b");
  });

  it.each(Object.keys(ENV))("%s が無いか空なら null", (name) => {
    expect(readGithubIdpConfig({ ...ENV, [name]: undefined })).toBeNull();
    expect(readGithubIdpConfig({ ...ENV, [name]: "" })).toBeNull();
  });

  const entry = (slot: string) => ({ slot, key_arn: keyArn(slot) });
  it.each([
    ["枠の一覧が JSON でない", { GITHUB_SIGNING_KEYS: "a" }],
    ["枠の一覧が配列でない", { GITHUB_SIGNING_KEYS: JSON.stringify(entry("a")) }],
    ["枠が 0 個", { GITHUB_SIGNING_KEYS: "[]" }],
    ["枠が 3 個", { GITHUB_SIGNING_KEYS: JSON.stringify([entry("a"), entry("b"), entry("c")]) }],
    ["枠の名前が重なる", { GITHUB_SIGNING_KEYS: JSON.stringify([entry("a"), entry("a")]) }],
    ["鍵の ARN が無い", { GITHUB_SIGNING_KEYS: JSON.stringify([{ slot: "a" }]) }],
    ["署名に使う枠が一覧に無い", { GITHUB_ACTIVE_SIGNING_KEY: "b" }],
    ["発行者の URL が https でない", { GITHUB_IDP_ISSUER: "http://api.example.com/idp/github" }],
    ["戻り先が https でない", { GITHUB_IDP_REDIRECT_URI: "http://login.example.com/oauth2/idpresponse" }],
  ])("%sなら null", (_name, change) => {
    expect(readGithubIdpConfig({ ...ENV, ...change })).toBeNull();
  });
});

describe("readParams", () => {
  it("名前と値の組を返す", () => {
    const read = readParams("grant_type=authorization_code&code=abc");
    expect(read).toEqual({ ok: true, params: new Map([["grant_type", "authorization_code"], ["code", "abc"]]) });
  });

  it.each([undefined, ""])("%j は空の組", (raw) => {
    expect(readParams(raw)).toEqual({ ok: true, params: new Map() });
  });

  it("+ と %20 を空白に戻す", () => {
    expect(readParams("a=x+y&b=x%20y")).toEqual({ ok: true, params: new Map([["a", "x y"], ["b", "x y"]]) });
  });

  it.each(["code=a&code=b", "code=a&code=a", "a=1&%61=2"])("同じ名前が 2 回出る %s は拒む", (raw) => {
    expect(readParams(raw)).toEqual({ ok: false });
  });
});

describe("応答の組み立て", () => {
  it("jsonResponse は JSON の本文と no-store を持つ", () => {
    const response = jsonResponse(401, { error: "invalid_token" }, { "www-authenticate": 'Bearer error="invalid_token"' });
    expect(response.statusCode).toBe(401);
    expect(response.headers).toEqual({
      "content-type": "application/json",
      "cache-control": "no-store",
      "www-authenticate": 'Bearer error="invalid_token"',
    });
    expect(JSON.parse(response.body)).toEqual({ error: "invalid_token" });
  });

  it("jsonResponse の追加の頭書きは no-store を上書きできない", () => {
    expect(jsonResponse(200, {}, { "cache-control": "max-age=60" }).headers["cache-control"]).toBe("no-store");
  });

  it("redirectResponse は 302 と Location と no-store を持つ", () => {
    expect(redirectResponse("https://example.com/next")).toEqual({
      statusCode: 302,
      headers: { location: "https://example.com/next", "cache-control": "no-store" },
      body: "",
    });
  });
});

describe("discoveryDocument", () => {
  it("4 つの端点の URL が issuer の下にあり、設計の値を持つ", () => {
    expect(discoveryDocument(CONFIG)).toEqual({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      userinfo_endpoint: `${ISSUER}/userinfo`,
      jwks_uri: `${ISSUER}/jwks`,
      response_types_supported: ["code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      token_endpoint_auth_methods_supported: ["client_secret_post"],
      claims_supported: ["sub", "email", "email_verified"],
    });
  });
});

describe("createGithubIdpHandler", () => {
  it("発見の文書の経路は 200 で文書を返す", async () => {
    const response = await setup().call(eventOf("GET", DISCOVERY));
    expect(response.statusCode).toBe(200);
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(JSON.parse(response.body ?? "")).toEqual(discoveryDocument(CONFIG));
  });

  it.each([
    ["GET", DISCOVERY],
    ["POST", "/idp/github/token"],
    ["GET", "/idp/github/acme-path-value"],
  ])("設定が null なら %s %s は 503 と temporarily_unavailable", async (method, path) => {
    const response = await setup(null).call(eventOf(method, path));
    expect(response.statusCode).toBe(503);
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(JSON.parse(response.body ?? "")).toEqual({ error: "temporarily_unavailable" });
  });

  it.each([
    ["GET", "/idp/github/acme-path-value"],
    ["GET", "/idp/github"],
    ["GET", `${DISCOVERY}/`],
    ["POST", DISCOVERY],
  ])("経路に無い %s %s は 404", async (method, path) => {
    const response = await setup().call(eventOf(method, path));
    expect(response.statusCode).toBe(404);
    expect(response.headers?.["cache-control"]).toBe("no-store");
  });

  it("端点が投げたら 503 と temporarily_unavailable にし、例外の文を本文に出さない", async () => {
    const response = await setup(throwingConfig()).call(eventOf("GET", DISCOVERY));
    expect(response.statusCode).toBe(503);
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(JSON.parse(response.body ?? "")).toEqual({ error: "temporarily_unavailable" });
  });

  it("形の違うイベントでも投げずに 503 を返す", async () => {
    const response = await setup().call({} as APIGatewayProxyEventV2);
    expect(response.statusCode).toBe(503);
    expect(response.headers?.["cache-control"]).toBe("no-store");
  });

  it.each([
    ["成功", CONFIG, DISCOVERY, { level: "info", endpoint: "discovery", outcome: "ok", status: 200 }],
    ["経路が無い", CONFIG, "/idp/github/acme-path-value", { level: "info", endpoint: "unknown", outcome: "not_found", status: 404 }],
    ["設定が無い", null, DISCOVERY, { level: "error", endpoint: "discovery", outcome: "temporarily_unavailable", status: 503 }],
  ] as const)("%sの要求は、端点の名前・結果の種類・状態・時間を 1 行で書く", async (_name, config, path, expected) => {
    const { call, logged } = setup(config);
    await call(eventOf("GET", path));
    expect(logged()).toHaveLength(1);
    const line = logged()[0] ?? {};
    expect(line).toMatchObject({ ...expected, fn: "github-idp-fn", request_id: "acme-request-1", duration_ms: 7 });
    expect(Object.keys(line).sort()).toEqual(["duration_ms", "endpoint", "fn", "level", "msg", "outcome", "request_id", "status", "time"]);
  });

  it.each([
    ["成功", CONFIG, DISCOVERY],
    ["経路が無い", CONFIG, "/idp/github/acme-path-value"],
    ["設定が無い", null, "/idp/github/token"],
    ["端点が投げた", throwingConfig(), DISCOVERY],
  ])("%sの要求のログに要求の値と例外の文が現れない", async (_name, config, path) => {
    const { call, lines } = setup(config);
    await call(eventOf("GET", path));
    expect(lines).toHaveLength(1);
    for (const value of REQUEST_VALUES) expect(lines.join("\n")).not.toContain(value);
  });
});
