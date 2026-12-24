import { createHash, createPublicKey, generateKeyPairSync, sign as rsaSign, verify as rsaVerify, type KeyObject } from "node:crypto";
import { GetPublicKeyCommand, SignCommand, type KMSClient } from "@aws-sdk/client-kms";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createClock } from "@nd-factory/core/clock";
import { WriteUnavailableError } from "@nd-factory/core/conditional-write";
import { createLogger } from "@nd-factory/core/log";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeTable } from "../../../packages/core/test/fakes/table.ts";
import { defaultGithubIdpDeps } from "../src/entries/github-idp-fn.ts";
import { githubPromptOf } from "../src/modules/github-idp/authorize.ts";
import { codeDigestOf, createCodeMarks } from "../src/modules/github-idp/code-marks.ts";
import { readGithubIdpConfig, type GithubIdpConfig } from "../src/modules/github-idp/config.ts";
import { createGithubClient } from "../src/modules/github-idp/github-client.ts";
import { jsonResponse, readParams, redirectResponse } from "../src/modules/github-idp/http.ts";
import { createGithubIdpHandler, discoveryDocument } from "../src/modules/github-idp/index.ts";
import type { CodeMarkPort, ExchangeResult, GithubIdpDeps, GithubPort, ReadResult } from "../src/modules/github-idp/ports.ts";
import { tokenErrorOf } from "../src/modules/github-idp/token.ts";
import { bearerTokenOf } from "../src/modules/github-idp/userinfo.ts";
import { signIdToken, type IdTokenClaims } from "../src/modules/oidc-signing/id-token.ts";
import { publicJwkOf } from "../src/modules/oidc-signing/keys.ts";
import { createKmsSigner } from "../src/modules/oidc-signing/kms-signer.ts";
import type { SignerPort } from "../src/modules/oidc-signing/ports.ts";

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

function setup(config: GithubIdpConfig | null = CONFIG, port: Partial<GithubPort> = {}, signerPort: SignerPort = signer, markPort: CodeMarkPort = marks) {
  const lines: string[] = [];
  let time = NOW;
  const deps: GithubIdpDeps = {
    config,
    github: { ...github, ...port },
    signer: signerPort,
    marks: markPort,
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

  // NOTE: 現状固定（#1822 のリファクタリングの前に、ログの文を固定する）
  it("要求ごとのログの文は「仲介の要求に答えた」（現状固定）", async () => {
    const { call, logged } = setup(CONFIG);
    await call(eventOf("GET", DISCOVERY));
    expect(logged()[0]?.["msg"]).toBe("仲介の要求に答えた");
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

const AUTHORIZE = "/idp/github/authorize";
const USERINFO = "/idp/github/userinfo";
const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";

// 利用者プールが送る認可の要求の引数
const AUTHORIZE_QUERY = {
  response_type: "code",
  client_id: "acme-client",
  redirect_uri: REDIRECT_URI,
  state: "acme-state-value",
  scope: "openid",
} as const;

// 値が undefined の引数は送らない
function authorizeEvent(change: Record<string, string | undefined> = {}): APIGatewayProxyEventV2 {
  const entries = Object.entries<string | undefined>({ ...AUTHORIZE_QUERY, ...change }).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return { ...eventOf("GET", AUTHORIZE), rawQueryString: new URLSearchParams(entries).toString() };
}

// 302 の送り先を、引数を除いた URL と引数に分ける
function locationOf(response: APIGatewayProxyStructuredResultV2) {
  const url = new URL(String(response.headers?.["location"]));
  return { target: `${url.origin}${url.pathname}`, params: Object.fromEntries(url.searchParams) };
}

describe("githubPromptOf", () => {
  it.each(["login", "select_account", "consent login", "select_account consent"])("%j は select_account", (prompt) => {
    expect(githubPromptOf(prompt)).toBe("select_account");
  });

  it.each([undefined, "", "consent", "none", "relogin", "login_hint"])("%j は付けない", (prompt) => {
    expect(githubPromptOf(prompt)).toBeNull();
  });
});

describe("認可の端点", () => {
  const sent = { client_id: "acme-client", redirect_uri: REDIRECT_URI, state: "acme-state-value", scope: "user:email" };

  it("GitHub の認可へ 302 し、client_id・redirect_uri・state をそのまま、scope を user:email にする", async () => {
    const response = await setup().call(authorizeEvent({ login: "acme-login", allow_signup: "true" }));
    expect(response.statusCode).toBe(302);
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(locationOf(response)).toEqual({ target: GITHUB_AUTHORIZE, params: sent });
  });

  it.each(["login", "select_account"])("prompt=%s の要求は GitHub へ prompt=select_account を付ける", async (prompt) => {
    const response = await setup().call(authorizeEvent({ prompt }));
    expect(locationOf(response).params).toEqual({ ...sent, prompt: "select_account" });
  });

  it("code_challenge と方式はあれば渡す", async () => {
    const challenge = { code_challenge: "acme-challenge", code_challenge_method: "S256" };
    const response = await setup().call(authorizeEvent(challenge));
    expect(locationOf(response).params).toEqual({ ...sent, ...challenge });
  });

  it("state の無い要求には state を足さない", async () => {
    const response = await setup().call(authorizeEvent({ state: undefined }));
    expect(locationOf(response).params).toEqual({ client_id: "acme-client", redirect_uri: REDIRECT_URI, scope: "user:email" });
  });

  it.each<[string, Record<string, string | undefined>]>([
    ["戻り先の宿が違う", { redirect_uri: "https://other.example.com/oauth2/idpresponse" }],
    ["戻り先が登録の後ろに続く（前方一致）", { redirect_uri: `${REDIRECT_URI}/extra` }],
    ["戻り先に問い合わせが付く", { redirect_uri: `${REDIRECT_URI}?next=x` }],
    ["戻り先が登録の頭だけ", { redirect_uri: "https://login.example.com/oauth2" }],
    ["戻り先の末尾に / が付く", { redirect_uri: `${REDIRECT_URI}/` }],
    ["戻り先の大文字小文字が違う", { redirect_uri: "https://login.example.com/oauth2/IdpResponse" }],
    ["戻り先が無い", { redirect_uri: undefined }],
    ["client_id が違う", { client_id: "acme-other" }],
    ["client_id が無い", { client_id: undefined }],
    ["戻り先も response_type も違う", { redirect_uri: "https://other.example.com/", response_type: "token" }],
    ["client_id も response_type も違う", { client_id: "acme-other", response_type: "token" }],
  ])("%s要求は 400 で、どこへも送らず認可コードを返さない", async (_name, change) => {
    const response = await setup().call(authorizeEvent(change));
    expect(response.statusCode).toBe(400);
    expect(response.headers).not.toHaveProperty("location");
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(JSON.parse(response.body ?? "")).toEqual({ error: "invalid_request" });
  });

  it("同じ名前の引数が 2 回ある要求は 400 で、どこへも送らない", async () => {
    const event = authorizeEvent();
    const query = `${event.rawQueryString}&redirect_uri=${encodeURIComponent("https://other.example.com/")}`;
    const response = await setup().call({ ...event, rawQueryString: query });
    expect(response.statusCode).toBe(400);
    expect(response.headers).not.toHaveProperty("location");
  });

  it.each(["token", "code id_token", undefined])("response_type が %j なら、戻り先へ unsupported_response_type と state を返す", async (responseType) => {
    const response = await setup().call(authorizeEvent({ response_type: responseType }));
    expect(response.statusCode).toBe(302);
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(locationOf(response)).toEqual({ target: REDIRECT_URI, params: { error: "unsupported_response_type", state: "acme-state-value" } });
  });

  it.each([
    ["成功", {}, "ok", 302],
    ["response_type の違い", { response_type: "token" }, "unsupported_response_type", 302],
    ["戻り先の違い", { redirect_uri: "https://other.example.com/acme-path-value" }, "invalid_request", 400],
  ])("%sのログは端点の名前と結果の種類を持ち、要求の値を持たない", async (_name, change, outcome, status) => {
    const { call, lines, logged } = setup();
    await call(authorizeEvent(change));
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toMatchObject({ endpoint: "authorize", outcome, status, level: "info" });
    for (const value of [...REQUEST_VALUES, "acme-client", "example.com"]) expect(lines.join("\n")).not.toContain(value);
  });
});

describe("bearerTokenOf", () => {
  it.each(["Bearer gho_abc123", "bearer gho_abc123", "BEARER gho_abc123"])("%j から token を取り出す", (header) => {
    expect(bearerTokenOf(header)).toBe("gho_abc123");
  });

  it.each([undefined, "", "Basic abc", "Bearer", "Bearer ", "Bearerabc", "Bearer a b", "Bearer a\r\nx: y", "x Bearer abc"])("%j は null", (header) => {
    expect(bearerTokenOf(header)).toBeNull();
  });
});

describe("userInfo の端点", () => {
  const EMAIL = "ops@example.com";
  const ID = 1234567;
  // GitHub の応答に login があっても、主体にも属性にも使わないことを見る
  const user = { id: ID, login: "acme-login" };

  type Reads = Partial<Pick<GithubPort, "readUser" | "readPrimaryEmail">>;

  // 渡した読みだけを差し替え、GitHub へ送った token を控える
  function userinfo(reads: Reads = {}) {
    const tokens: string[] = [];
    const answers: Required<Reads> = {
      readUser: async () => ({ kind: "ok", value: user }),
      readPrimaryEmail: async () => ({ kind: "ok", value: { email: EMAIL, verified: true } }),
      ...reads,
    };
    const harness = setup(CONFIG, {
      readUser: (token) => {
        tokens.push(token);
        return answers.readUser(token);
      },
      readPrimaryEmail: (token) => {
        tokens.push(token);
        return answers.readPrimaryEmail(token);
      },
    });
    // eventOf は Authorization: Bearer acme-access-value を持つ
    return { ...harness, tokens, respond: () => harness.call(eventOf("GET", USERINFO)) };
  }

  it("sub は GitHub の数値の利用者 ID の 10 進の文字列で、主のアドレスと検証済みの値を返す", async () => {
    const { respond, tokens } = userinfo();
    const response = await respond();
    expect(response.statusCode).toBe(200);
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(JSON.parse(response.body ?? "")).toEqual({ sub: "1234567", email: EMAIL, email_verified: true });
    expect(tokens).toEqual(["acme-access-value", "acme-access-value"]);
  });

  it("主のアドレスが未検証なら email_verified は false", async () => {
    const response = await userinfo({ readPrimaryEmail: async () => ({ kind: "ok", value: { email: EMAIL, verified: false } }) }).respond();
    expect(JSON.parse(response.body ?? "")).toEqual({ sub: "1234567", email: EMAIL, email_verified: false });
  });

  // GitHub が 403・404 で読みを許さないときも、ポートは null を返す
  it("主のアドレスが無いか読めなければ、sub と email_verified: false だけを返す", async () => {
    const response = await userinfo({ readPrimaryEmail: async () => ({ kind: "ok", value: null }) }).respond();
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "")).toEqual({ sub: "1234567", email_verified: false });
  });

  const expectInvalidToken = (response: APIGatewayProxyStructuredResultV2): void => {
    expect(response.statusCode).toBe(401);
    expect(response.headers?.["www-authenticate"]).toBe('Bearer error="invalid_token"');
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(JSON.parse(response.body ?? "")).toEqual({ error: "invalid_token" });
  };

  it.each([undefined, "Basic acme-access-value"])("Authorization が %j なら 401 で、GitHub を呼ばない", async (authorization) => {
    const { call, tokens } = userinfo();
    const headers = authorization === undefined ? {} : { authorization };
    expectInvalidToken(await call({ ...eventOf("GET", USERINFO), headers }));
    expect(tokens).toEqual([]);
  });

  const rejected = async (): Promise<ReadResult<never>> => ({ kind: "token_rejected" });
  const unreachable = async (): Promise<ReadResult<never>> => unavailableRead;

  it.each<[string, Reads]>([
    ["/user", { readUser: rejected }],
    ["/user/emails", { readPrimaryEmail: rejected }],
  ])("GitHub が %s で token を拒んだら 401", async (_name, reads) => {
    expectInvalidToken(await userinfo(reads).respond());
  });

  it.each<[string, Reads]>([
    ["/user", { readUser: unreachable }],
    ["/user/emails", { readPrimaryEmail: unreachable }],
  ])("GitHub の %s に届かなければ 503 で、属性を返さない", async (_name, reads) => {
    const response = await userinfo(reads).respond();
    expect(response.statusCode).toBe(503);
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(JSON.parse(response.body ?? "")).toEqual({ error: "temporarily_unavailable" });
  });

  it.each<[string, Reads, number, string]>([
    ["成功", {}, 200, "ok"],
    ["token の拒否", { readUser: rejected }, 401, "invalid_token"],
    ["届かない", { readUser: unreachable }, 503, "temporarily_unavailable"],
  ])("%sのログに token・利用者 ID・メールアドレスが現れない", async (_name, reads, status, outcome) => {
    const { respond, lines, logged } = userinfo(reads);
    await respond();
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toMatchObject({ endpoint: "userinfo", status, outcome });
    for (const value of [...REQUEST_VALUES, EMAIL, String(ID), "acme-login"]) expect(lines.join("\n")).not.toContain(value);
  });
});

// テストの中で作った RSA の鍵で、KMS の署名のポートを差し替える
type TestKey = { readonly privateKey: KeyObject; readonly publicKey: KeyObject; readonly der: Uint8Array };

function testKey(): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { privateKey, publicKey, der: new Uint8Array(publicKey.export({ type: "spki", format: "der" })) };
}

const KEYS: Readonly<Record<string, TestKey>> = { a: testKey(), b: testKey() };

function keyOf(slot: string): TestKey {
  const key = KEYS[slot];
  if (key === undefined) throw new Error(`知らない枠 ${slot}`);
  return key;
}

// 署名と公開鍵の読みを枠の名前で控える
function testSigner() {
  const signed: string[] = [];
  const read: string[] = [];
  const port: SignerPort = {
    sign: async (slot, message) => {
      signed.push(slot);
      return new Uint8Array(rsaSign("sha256", message, keyOf(slot).privateKey));
    },
    publicKey: async (slot) => {
      read.push(slot);
      return keyOf(slot).der;
    },
  };
  return { port, signed, read };
}

const TWO_SLOTS: GithubIdpConfig = {
  ...CONFIG,
  signingKeys: [
    { slot: "a", keyArn: keyArn("a") },
    { slot: "b", keyArn: keyArn("b") },
  ],
  activeSlot: "b",
};

const JWKS = "/idp/github/jwks";

const createHashBase64url = (der: Uint8Array): string => createHash("sha256").update(der).digest("base64url");

function decodePart(part: string | undefined): Record<string, unknown> {
  return JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
}

describe("publicJwkOf", () => {
  it("RSA の JWK にし、kid は DER の SHA-256 の base64url", () => {
    const jwk = publicJwkOf(keyOf("a").der);
    const expected = keyOf("a").publicKey.export({ format: "jwk" });
    expect(jwk).toEqual({
      kty: "RSA",
      use: "sig",
      alg: "RS256",
      n: expected.n,
      e: expected.e,
      kid: createHashBase64url(keyOf("a").der),
    });
  });

  it("鍵が違えば kid も違う", () => {
    expect(publicJwkOf(keyOf("a").der).kid).not.toBe(publicJwkOf(keyOf("b").der).kid);
  });

  it("JWK から作った公開鍵で、元の秘密鍵の署名を検証できる", () => {
    const message = Buffer.from("acme-message");
    const signature = rsaSign("sha256", message, keyOf("a").privateKey);
    const key = createPublicKey({ key: { ...publicJwkOf(keyOf("a").der) }, format: "jwk" });
    expect(rsaVerify("sha256", message, key, signature)).toBe(true);
  });
});

describe("公開鍵の端点", () => {
  it("枠の数だけ JWK を返し、kid が publicJwkOf と一致する", async () => {
    const { port, read } = testSigner();
    const response = await setup(TWO_SLOTS, {}, port).call(eventOf("GET", JWKS));
    expect(response.statusCode).toBe(200);
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(JSON.parse(response.body ?? "")).toEqual({ keys: [publicJwkOf(keyOf("a").der), publicJwkOf(keyOf("b").der)] });
    expect([...read].sort()).toEqual(["a", "b"]);
  });

  it("枠が 1 つなら JWK を 1 つ返す", async () => {
    const response = await setup(CONFIG, {}, testSigner().port).call(eventOf("GET", JWKS));
    expect(JSON.parse(response.body ?? "")).toEqual({ keys: [publicJwkOf(keyOf("a").der)] });
  });

  it("JWK は鍵の資源の ID を持たない", async () => {
    const response = await setup(TWO_SLOTS, {}, testSigner().port).call(eventOf("GET", JWKS));
    expect(response.body).not.toContain("arn:");
    expect(response.body).not.toContain("<account>");
  });

  it("署名のポートが投げたら 503 と temporarily_unavailable にし、ログは error の 1 行", async () => {
    const failing: SignerPort = { sign: unused, publicKey: async () => Promise.reject(new Error("acme-secret-value")) };
    const { call, lines, logged } = setup(TWO_SLOTS, {}, failing);
    const response = await call(eventOf("GET", JWKS));
    expect(response.statusCode).toBe(503);
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(JSON.parse(response.body ?? "")).toEqual({ error: "temporarily_unavailable" });
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toMatchObject({ level: "error", endpoint: "jwks", outcome: "temporarily_unavailable", status: 503 });
    for (const value of REQUEST_VALUES) expect(lines.join("\n")).not.toContain(value);
  });
});

describe("signIdToken", () => {
  const iat = Math.floor(NOW / 1000);
  const CLAIMS: IdTokenClaims = { iss: ISSUER, sub: "1234567", aud: "acme-client", iat, exp: iat + 300 };

  it("ヘッダーは RS256・JWT・署名に使った枠の公開鍵の kid を持つ", async () => {
    const { port, signed } = testSigner();
    const [header] = (await signIdToken(CLAIMS, port, "b")).split(".");
    expect(decodePart(header)).toEqual({ alg: "RS256", typ: "JWT", kid: publicJwkOf(keyOf("b").der).kid });
    expect(signed).toEqual(["b"]);
  });

  it("本文は iss・sub・aud・iat・exp の 5 つの値で、exp は iat + 300", async () => {
    const [, payload] = (await signIdToken(CLAIMS, testSigner().port, "a")).split(".");
    const body = decodePart(payload);
    expect(body).toEqual({ iss: ISSUER, sub: "1234567", aud: "acme-client", iat, exp: iat + 300 });
    expect(body["exp"]).toBe(iat + 300);
  });

  it("JWS の compact の形で、公開鍵の端点の JWK で検証でき、別の枠の鍵では検証できない", async () => {
    const token = await signIdToken(CLAIMS, testSigner().port, "a");
    const parts = token.split(".");
    expect(parts).toHaveLength(3);
    const [header, payload, signature] = parts;
    const input = Buffer.from(`${header}.${payload}`);
    const verifyWith = (slot: string): boolean =>
      rsaVerify("sha256", input, createPublicKey({ key: { ...publicJwkOf(keyOf(slot).der) }, format: "jwk" }), Buffer.from(signature ?? "", "base64url"));
    expect(verifyWith("a")).toBe(true);
    expect(verifyWith("b")).toBe(false);
  });

  it("署名のポートが投げたら、そのまま投げる", async () => {
    const failing: SignerPort = { ...testSigner().port, sign: async () => Promise.reject(new Error("署名できない")) };
    await expect(signIdToken(CLAIMS, failing, "a")).rejects.toThrow("署名できない");
  });
});

const TOKEN = "/idp/github/token";

// 利用者プールが送る token の要求の本文
const TOKEN_FORM = {
  grant_type: "authorization_code",
  code: "acme-code-value",
  redirect_uri: REDIRECT_URI,
  client_id: "acme-client",
  client_secret: "acme-secret-value",
} as const;

// 値が undefined の引数は送らない
function tokenBody(change: Record<string, string | undefined> = {}): string {
  const entries = Object.entries<string | undefined>({ ...TOKEN_FORM, ...change }).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return new URLSearchParams(entries).toString();
}

function tokenEvent(body: string = tokenBody()): APIGatewayProxyEventV2 {
  return { ...eventOf("POST", TOKEN), rawQueryString: "", headers: {}, body };
}

type TokenFakes = {
  readonly config?: GithubIdpConfig;
  readonly exchange?: ExchangeResult;
  readonly user?: ReadResult<{ readonly id: number }>;
  readonly markFailure?: Error;
  readonly signer?: Partial<SignerPort>;
};

const GITHUB_ID = 1234567;
const GITHUB_ACCESS = "acme-access-value";
// GitHub の応答に login があっても、主体に使わないことを見る
const GITHUB_USER = { id: GITHUB_ID, login: "acme-login" };

// GitHub・印・署名の口を控えつきで差し替える。calls は呼んだ順
function tokenHarness(fakes: TokenFakes = {}) {
  const calls: string[] = [];
  const exchanged: Parameters<GithubPort["exchangeCode"]>[0][] = [];
  const marked: string[] = [];
  const userTokens: string[] = [];
  const keys = testSigner();
  const signerPort: SignerPort = { ...keys.port, ...fakes.signer };
  const port: Partial<GithubPort> = {
    exchangeCode: async (request) => {
      calls.push("exchange");
      exchanged.push(request);
      return fakes.exchange ?? { kind: "ok", accessToken: GITHUB_ACCESS };
    },
    readUser: async (token) => {
      calls.push("user");
      userTokens.push(token);
      return fakes.user ?? { kind: "ok", value: GITHUB_USER };
    },
  };
  // 無いときだけ書く行の代わり
  const rows = new Set<string>();
  const markPort: CodeMarkPort = {
    markUsed: async (code) => {
      calls.push("mark");
      marked.push(code);
      if (fakes.markFailure !== undefined) throw fakes.markFailure;
      if (rows.has(code)) return "already_used";
      rows.add(code);
      return "marked";
    },
  };
  const recorded: SignerPort = {
    publicKey: (slot) => signerPort.publicKey(slot),
    sign: (slot, message) => {
      calls.push("sign");
      return signerPort.sign(slot, message);
    },
  };
  const harness = setup(fakes.config ?? CONFIG, port, recorded, markPort);
  const respond = (body?: string) => harness.call(tokenEvent(body));
  return { ...harness, respond, calls, exchanged, marked, userTokens, signedSlots: keys.signed };
}

const bodyOf = (response: APIGatewayProxyStructuredResultV2): Record<string, unknown> => JSON.parse(response.body ?? "") as Record<string, unknown>;

// 失敗の応答は誤りの符号だけの本文で、ID token も access token も持たない
function expectTokenError(response: APIGatewayProxyStructuredResultV2, status: number, error: string): void {
  expect(response.statusCode).toBe(status);
  expect(response.headers?.["cache-control"]).toBe("no-store");
  expect(bodyOf(response)).toEqual({ error });
  expect(response.body).not.toContain("id_token");
  expect(response.body).not.toContain(GITHUB_ACCESS);
}

describe("tokenErrorOf", () => {
  it.each<[Exclude<ExchangeResult, { kind: "ok" }>, 400 | 503, string]>([
    [{ kind: "client_rejected", error: "incorrect_client_credentials" }, 400, "invalid_client"],
    [{ kind: "client_rejected" }, 400, "invalid_client"],
    [{ kind: "grant_rejected", error: "bad_verification_code" }, 400, "invalid_grant"],
    [{ kind: "grant_rejected" }, 400, "invalid_grant"],
    [{ kind: "unavailable" }, 503, "temporarily_unavailable"],
  ])("%j は %i %s", (result, status, error) => {
    expect(tokenErrorOf(result)).toEqual({ status, error });
  });
});

describe("token の端点", () => {
  const iat = Math.floor(NOW / 1000);

  function idTokenOf(response: APIGatewayProxyStructuredResultV2) {
    const parts = String(bodyOf(response)["id_token"]).split(".");
    expect(parts).toHaveLength(3);
    const [header, payload, signature] = parts;
    return { header: decodePart(header), payload: decodePart(payload), input: Buffer.from(`${header}.${payload}`), signature: Buffer.from(signature ?? "", "base64url") };
  }

  it("GitHub の access token と ID token を no-store で返す", async () => {
    const response = await tokenHarness().respond();
    expect(response.statusCode).toBe(200);
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(bodyOf(response)).toEqual({ access_token: GITHUB_ACCESS, token_type: "Bearer", id_token: expect.any(String), scope: "openid" });
  });

  it("ID token の sub は GitHub の数値の利用者 ID の 10 進の文字列で、login を含まない", async () => {
    const response = await tokenHarness().respond();
    const { header, payload, input, signature } = idTokenOf(response);
    // テストの時計は読むたびに 7 ミリ秒進むが、秒は NOW のまま変わらない
    expect(payload).toEqual({ iss: ISSUER, sub: String(GITHUB_ID), aud: "acme-client", iat, exp: iat + 300 });
    expect(JSON.stringify([header, payload])).not.toContain("acme-login");
    expect(rsaVerify("sha256", input, keyOf("a").publicKey, signature)).toBe(true);
  });

  it("署名に使う枠の鍵で署名し、kid はその枠の公開鍵の指紋", async () => {
    const { respond, signedSlots } = tokenHarness({ config: TWO_SLOTS });
    const { header } = idTokenOf(await respond());
    expect(header["kid"]).toBe(publicJwkOf(keyOf("b").der).kid);
    expect(signedSlots).toEqual(["b"]);
  });

  it("交換・印・利用者の読み・署名の順に呼び、要求の値を GitHub へ渡す", async () => {
    const { respond, calls, exchanged, marked, userTokens } = tokenHarness();
    await respond(tokenBody({ code_verifier: "acme-verifier-value" }));
    expect(calls).toEqual(["exchange", "mark", "user", "sign"]);
    expect(exchanged).toEqual([
      { code: "acme-code-value", clientId: "acme-client", clientSecret: "acme-secret-value", redirectUri: REDIRECT_URI, codeVerifier: "acme-verifier-value" },
    ]);
    expect(marked).toEqual(["acme-code-value"]);
    expect(userTokens).toEqual([GITHUB_ACCESS]);
  });

  it("code_verifier の無い要求は、GitHub へも渡さない", async () => {
    const { respond, exchanged } = tokenHarness();
    await respond();
    expect(exchanged[0]).not.toHaveProperty("codeVerifier");
  });

  it("Base64 の本文も読む", async () => {
    const { call } = tokenHarness();
    const response = await call({ ...tokenEvent(Buffer.from(tokenBody()).toString("base64")), isBase64Encoded: true });
    expect(response.statusCode).toBe(200);
  });

  // 照合の順の表の行（GitHub へ送る前の 4 つ）
  it.each<[string, Record<string, string | undefined>, string]>([
    ["grant_type が違う", { grant_type: "refresh_token" }, "unsupported_grant_type"],
    ["grant_type が無い", { grant_type: undefined }, "unsupported_grant_type"],
    ["client_id が違う（クライアントの認証が合わない）", { client_id: "acme-other" }, "invalid_client"],
    ["client_id が無い", { client_id: undefined }, "invalid_client"],
    ["client_secret が空", { client_secret: "" }, "invalid_client"],
    ["client_secret が無い", { client_secret: undefined }, "invalid_client"],
    ["code が空", { code: "" }, "invalid_request"],
    ["code が無い", { code: undefined }, "invalid_request"],
    ["redirect_uri が違う", { redirect_uri: "https://other.example.com/oauth2/idpresponse" }, "invalid_grant"],
    ["redirect_uri が登録の後ろに続く", { redirect_uri: `${REDIRECT_URI}/` }, "invalid_grant"],
    ["redirect_uri が無い", { redirect_uri: undefined }, "invalid_grant"],
    ["grant_type も後ろの値も違う", { grant_type: "password", client_id: "acme-other", code: "", redirect_uri: "x" }, "unsupported_grant_type"],
    ["client_id も後ろの値も違う", { client_id: "acme-other", code: "", redirect_uri: "x" }, "invalid_client"],
    ["code も redirect_uri も違う", { code: "", redirect_uri: "x" }, "invalid_request"],
  ])("%s要求は 400 で、GitHub も印の口も呼ばず ID token を出さない", async (_name, change, error) => {
    const { respond, calls } = tokenHarness();
    expectTokenError(await respond(tokenBody(change)), 400, error);
    expect(calls).toEqual([]);
  });

  it("同じ名前の引数が 2 回ある本文は 400 invalid_request で、GitHub を呼ばない", async () => {
    const { respond, calls } = tokenHarness();
    expectTokenError(await respond(`${tokenBody()}&code=acme-other-code`), 400, "invalid_request");
    expect(calls).toEqual([]);
  });

  it.each<[string, ExchangeResult, number, string]>([
    ["GitHub がクライアントの認証を拒む", { kind: "client_rejected", error: "incorrect_client_credentials" }, 400, "invalid_client"],
    ["期限を過ぎた認可コードを GitHub が拒む", { kind: "grant_rejected", error: "bad_verification_code" }, 400, "invalid_grant"],
    ["GitHub に届かない", { kind: "unavailable" }, 503, "temporarily_unavailable"],
  ])("%sと、印の口を呼ばず ID token を出さない", async (_name, exchange, status, error) => {
    const { respond, calls } = tokenHarness({ exchange });
    expectTokenError(await respond(), status, error);
    expect(calls).toEqual(["exchange"]);
  });

  it("GitHub との交換が投げたら 503 で、印の口を呼ばない", async () => {
    const calls: string[] = [];
    const failing = setup(CONFIG, { exchangeCode: async () => Promise.reject(new Error("acme-secret-value")) }, signer, {
      markUsed: async () => {
        calls.push("mark");
        return "marked";
      },
    });
    expectTokenError(await failing.call(tokenEvent()), 503, "temporarily_unavailable");
    expect(calls).toEqual([]);
  });

  // GitHub が両方の交換に成功を返しても、印の行を書けた 1 つだけが ID token を返す
  it("同じ認可コードの 2 回目の交換は 400 invalid_grant で、利用者を読まず ID token を出さない", async () => {
    const { respond, calls } = tokenHarness();
    expect((await respond()).statusCode).toBe(200);
    calls.length = 0;
    expectTokenError(await respond(), 400, "invalid_grant");
    expect(calls).toEqual(["exchange", "mark"]);
  });

  it("同じ認可コードの要求が並んでも、ID token を返すのは 1 つだけ", async () => {
    const { respond } = tokenHarness();
    const responses = await Promise.all([respond(), respond()]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 400]);
    expect(responses.filter((response) => response.body?.includes("id_token"))).toHaveLength(1);
  });

  it("印を書けなければ 503 で、利用者を読まない", async () => {
    const { respond, calls } = tokenHarness({ markFailure: new Error("acme-secret-value") });
    expectTokenError(await respond(), 503, "temporarily_unavailable");
    expect(calls).toEqual(["exchange", "mark"]);
  });

  it.each<[string, ReadResult<{ readonly id: number }>, number, string]>([
    ["GitHub が token を拒む", { kind: "token_rejected" }, 400, "invalid_grant"],
    ["GitHub に届かない", { kind: "unavailable" }, 503, "temporarily_unavailable"],
  ])("利用者の読みで%sと、署名せず ID token を出さない", async (_name, user, status, error) => {
    const { respond, calls } = tokenHarness({ user });
    expectTokenError(await respond(), status, error);
    expect(calls).toEqual(["exchange", "mark", "user"]);
  });

  const failure = async (): Promise<never> => Promise.reject(new Error("acme-secret-value"));

  it.each<[string, Partial<SignerPort>]>([
    ["署名", { sign: failure }],
    ["公開鍵の読み", { publicKey: failure }],
  ])("%sに失敗したら 503 で、ID token を出さない", async (_name, signerPort) => {
    const { respond } = tokenHarness({ signer: signerPort });
    expectTokenError(await respond(), 503, "temporarily_unavailable");
  });

  it.each<[string, ExchangeResult, Record<string, unknown>]>([
    ["クライアントの拒否", { kind: "client_rejected", error: "incorrect_client_credentials" }, { kind: "client_rejected", github_error: "incorrect_client_credentials" }],
    ["コードの拒否", { kind: "grant_rejected", error: "bad_verification_code" }, { kind: "grant_rejected", github_error: "bad_verification_code" }],
    ["届かない", { kind: "unavailable" }, { kind: "unavailable" }],
  ])("GitHub との交換の%sは、結果の種類と GitHub の誤りの符号を warn で書く", async (_name, exchange, fields) => {
    const { respond, logged } = tokenHarness({ exchange });
    await respond();
    expect(logged()).toHaveLength(2);
    expect(logged()[0]).toMatchObject({ level: "warn", endpoint: "token", ...fields });
    expect(logged()[1]).toMatchObject({ endpoint: "token", status: exchange.kind === "unavailable" ? 503 : 400 });
  });

  it.each<[string, TokenFakes, number]>([
    ["成功", {}, 1],
    ["交換の拒否", { exchange: { kind: "grant_rejected", error: "bad_verification_code" } }, 2],
    ["印の失敗", { markFailure: new Error("acme-secret-value") }, 1],
    ["利用者の読みの拒否", { user: { kind: "token_rejected" } }, 1],
    ["署名の失敗", { signer: { sign: failure } }, 1],
  ])("%sのログに code・client secret・token・利用者 ID が現れない", async (_name, fakes, count) => {
    const { respond, lines } = tokenHarness(fakes);
    const response = await respond(tokenBody({ code_verifier: "acme-verifier-value" }));
    const idToken = response.statusCode === 200 ? String(bodyOf(response)["id_token"]) : null;
    expect(lines).toHaveLength(count);
    const written = lines.join("\n");
    for (const value of [...REQUEST_VALUES, String(GITHUB_ID), "acme-login", ...(idToken === null ? [] : [idToken, ...idToken.split(".")])]) {
      expect(written).not.toContain(value);
    }
  });
});

// ここから下は口の中身。GitHub は fetch の差し替え、KMS はクライアントの差し替え、表は偽の表で確かめる

type GithubCall = { readonly method: string; readonly url: string; readonly headers: Headers; readonly body: string };

// 決まった応答を返す偽の GitHub。status が 0 なら届かない
function fakeGithub(answer: (url: string) => { readonly status: number; readonly body?: unknown }) {
  const calls: GithubCall[] = [];
  const lines: string[] = [];
  const fetch = async (input: Request): Promise<Response> => {
    calls.push({ method: input.method, url: input.url, headers: input.headers, body: await input.clone().text() });
    const { status, body } = answer(input.url);
    if (status === 0) throw new TypeError("fetch failed");
    return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  const log = createLogger({ request_id: "acme-request-1", fn: "github-idp-fn", endpoint: "token" }, (line) => lines.push(line));
  return { client: createGithubClient({ log, clock: createClock(), fetch }), calls, lines };
}

// 冪等な読みの再試行の待ちは偽のタイマーで進める
async function settle<T>(promise: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return promise;
}

const EXCHANGE = { code: "acme-code-value", clientId: "acme-client", clientSecret: "acme-secret-value", redirectUri: REDIRECT_URI } as const;

describe("createGithubClient", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("交換は GitHub へフォームの本文を 1 回 POST し、JSON の応答を求める", async () => {
    const { client, calls } = fakeGithub(() => ({ status: 200, body: { access_token: GITHUB_ACCESS, token_type: "bearer" } }));
    expect(await settle(client.exchangeCode(EXCHANGE))).toEqual({ kind: "ok", accessToken: GITHUB_ACCESS });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", url: "https://github.com/login/oauth/access_token" });
    expect(calls[0]?.headers.get("accept")).toBe("application/json");
    expect(calls[0]?.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.body))).toEqual({
      client_id: "acme-client",
      client_secret: "acme-secret-value",
      code: "acme-code-value",
      redirect_uri: REDIRECT_URI,
    });
  });

  it("code_verifier があれば交換の本文に足す", async () => {
    const { client, calls } = fakeGithub(() => ({ status: 200, body: { access_token: GITHUB_ACCESS } }));
    await settle(client.exchangeCode({ ...EXCHANGE, codeVerifier: "acme-verifier-value" }));
    expect(new URLSearchParams(calls[0]?.body).get("code_verifier")).toBe("acme-verifier-value");
  });

  it.each<[string, number, unknown, ExchangeResult]>([
    ["200 で error が incorrect_client_credentials", 200, { error: "incorrect_client_credentials" }, { kind: "client_rejected", error: "incorrect_client_credentials" }],
    ["401", 401, {}, { kind: "client_rejected" }],
    ["200 で error が bad_verification_code", 200, { error: "bad_verification_code" }, { kind: "grant_rejected", error: "bad_verification_code" }],
    ["200 で error が redirect_uri_mismatch", 200, { error: "redirect_uri_mismatch" }, { kind: "grant_rejected", error: "redirect_uri_mismatch" }],
    ["200 で error と access_token の両方", 200, { error: "bad_verification_code", access_token: "acme-access-value" }, { kind: "grant_rejected", error: "bad_verification_code" }],
    ["404", 404, {}, { kind: "grant_rejected" }],
    ["422", 422, { error: "unprocessable" }, { kind: "grant_rejected" }],
    ["届かない", 0, undefined, { kind: "unavailable" }],
    ["500", 500, {}, { kind: "unavailable" }],
    ["503", 503, {}, { kind: "unavailable" }],
    ["302", 302, {}, { kind: "unavailable" }],
    ["200 で access_token も error も無い", 200, { token_type: "bearer" }, { kind: "unavailable" }],
    ["200 で access_token が空", 200, { access_token: "" }, { kind: "unavailable" }],
    ["200 で access_token が文字列でない", 200, { access_token: 1 }, { kind: "unavailable" }],
    ["200 で本文が無い", 200, undefined, { kind: "unavailable" }],
  ])("交換の%sを対応の結果にする", async (_name, status, body, expected) => {
    const { client } = fakeGithub(() => ({ status, body }));
    expect(await settle(client.exchangeCode(EXCHANGE))).toEqual(expected);
  });

  it("交換は冪等でないので、503 を繰り返さない", async () => {
    const { client, calls } = fakeGithub(() => ({ status: 503, body: {} }));
    await settle(client.exchangeCode(EXCHANGE));
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["/user", "https://api.github.com/user"],
    ["/user/emails", "https://api.github.com/user/emails"],
  ])("%s の読みは Bearer の token と GitHub の REST のヘッダーで GET する", async (path, url) => {
    const { client, calls } = fakeGithub(() => ({ status: 401, body: {} }));
    await settle<unknown>(path === "/user" ? client.readUser(GITHUB_ACCESS) : client.readPrimaryEmail(GITHUB_ACCESS));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", url });
    expect(Object.fromEntries(calls[0]?.headers ?? [])).toMatchObject({
      authorization: `Bearer ${GITHUB_ACCESS}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "nd-factory-github-idp",
    });
  });

  it.each<[string, number, unknown, ReadResult<{ readonly id: number }>]>([
    ["200 で id が正の整数", 200, { id: GITHUB_ID, login: "acme-login" }, { kind: "ok", value: { id: GITHUB_ID } }],
    ["401", 401, {}, { kind: "token_rejected" }],
    ["403", 403, {}, { kind: "unavailable" }],
    ["404", 404, {}, { kind: "unavailable" }],
    ["500", 500, {}, { kind: "unavailable" }],
    ["届かない", 0, undefined, { kind: "unavailable" }],
    ["200 で id が無い", 200, { login: "acme-login" }, { kind: "unavailable" }],
    ["200 で id が文字列", 200, { id: "123" }, { kind: "unavailable" }],
    ["200 で id が 0", 200, { id: 0 }, { kind: "unavailable" }],
    ["200 で id が小数", 200, { id: 1.5 }, { kind: "unavailable" }],
  ])("/user の%sを対応の結果にする", async (_name, status, body, expected) => {
    const { client } = fakeGithub(() => ({ status, body }));
    expect(await settle(client.readUser(GITHUB_ACCESS))).toEqual(expected);
  });

  const other = { email: "other@example.com", primary: false, verified: true };
  it.each<[string, number, unknown, ReadResult<{ readonly email: string; readonly verified: boolean } | null>]>([
    ["主のアドレスが検証済み", 200, [other, { email: "ops@example.com", primary: true, verified: true }], { kind: "ok", value: { email: "ops@example.com", verified: true } }],
    ["主のアドレスが未検証", 200, [other, { email: "ops@example.com", primary: true, verified: false }], { kind: "ok", value: { email: "ops@example.com", verified: false } }],
    ["検証の値が真偽値でない", 200, [{ email: "ops@example.com", primary: true, verified: "true" }], { kind: "ok", value: { email: "ops@example.com", verified: false } }],
    ["主のアドレスが無い", 200, [other], { kind: "ok", value: null }],
    ["主の要素にアドレスが無い", 200, [{ primary: true, verified: true }], { kind: "ok", value: null }],
    ["403", 403, {}, { kind: "ok", value: null }],
    ["404", 404, {}, { kind: "ok", value: null }],
    ["401", 401, {}, { kind: "token_rejected" }],
    ["422", 422, {}, { kind: "unavailable" }],
    ["500", 500, {}, { kind: "unavailable" }],
    ["届かない", 0, undefined, { kind: "unavailable" }],
    ["200 で配列でない", 200, { email: "ops@example.com" }, { kind: "unavailable" }],
  ])("/user/emails の%sを対応の結果にする", async (_name, status, body, expected) => {
    const { client } = fakeGithub(() => ({ status, body }));
    expect(await settle(client.readPrimaryEmail(GITHUB_ACCESS))).toEqual(expected);
  });

  it("成功と失敗のログに code・client secret・token・利用者 ID・メールアドレスが現れない", async () => {
    const answers: Record<string, unknown> = {
      "https://github.com/login/oauth/access_token": { access_token: GITHUB_ACCESS },
      "https://api.github.com/user": { id: GITHUB_ID },
      "https://api.github.com/user/emails": [{ email: "ops@example.com", primary: true, verified: true }],
    };
    for (const status of [200, 401, 500, 0]) {
      const { client, lines } = fakeGithub((url) => ({ status, body: answers[url] }));
      await settle(client.exchangeCode({ ...EXCHANGE, codeVerifier: "acme-verifier-value" }));
      await settle(client.readUser(GITHUB_ACCESS));
      await settle(client.readPrimaryEmail(GITHUB_ACCESS));
      expect(lines.length).toBeGreaterThan(0);
      const written = lines.join("\n");
      for (const value of [...REQUEST_VALUES, GITHUB_ACCESS, String(GITHUB_ID), "ops@example.com"]) {
        expect(written).not.toContain(value);
      }
    }
  });
});

// KMS のクライアントの差し替え。送られたコマンドを控え、fail が正の間は失敗する
function fakeKms() {
  const sent: (SignCommand | GetPublicKeyCommand)[] = [];
  const state = { fail: 0, empty: false };
  const client = {
    send: async (command: SignCommand | GetPublicKeyCommand): Promise<unknown> => {
      sent.push(command);
      if (state.fail > 0) {
        state.fail -= 1;
        throw new Error("KMSInternalException");
      }
      if (state.empty) return {};
      const keyId = command.input.KeyId ?? "";
      return command instanceof SignCommand ? { Signature: new TextEncoder().encode(`sig:${keyId}`) } : { PublicKey: new TextEncoder().encode(`der:${keyId}`) };
    },
  } as unknown as KMSClient;
  const signerOf = () =>
    createKmsSigner(client, [
      { slot: "a", keyArn: keyArn("a") },
      { slot: "b", keyArn: keyArn("b") },
    ]);
  return { sent, state, signer: signerOf() };
}

const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe("createKmsSigner", () => {
  it("枠の鍵で、RAW のメッセージを RSASSA_PKCS1_V1_5_SHA_256 で署名する", async () => {
    const { signer: kms, sent } = fakeKms();
    const message = new TextEncoder().encode("acme-message");
    expect(textOf(await kms.sign("b", message))).toBe(`sig:${keyArn("b")}`);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(SignCommand);
    expect(sent[0]?.input).toEqual({ KeyId: keyArn("b"), Message: message, MessageType: "RAW", SigningAlgorithm: "RSASSA_PKCS1_V1_5_SHA_256" });
  });

  it("公開鍵を枠の鍵で読み、同じ枠の 2 回目と並んだ読みは KMS を呼ばない", async () => {
    const { signer: kms, sent } = fakeKms();
    const [first, second] = await Promise.all([kms.publicKey("a"), kms.publicKey("a")]);
    expect(textOf(first)).toBe(`der:${keyArn("a")}`);
    expect(second).toEqual(first);
    expect(await kms.publicKey("a")).toEqual(first);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(GetPublicKeyCommand);
    expect(textOf(await kms.publicKey("b"))).toBe(`der:${keyArn("b")}`);
    expect(sent).toHaveLength(2);
  });

  it("公開鍵の読みに失敗したら控えず、次の呼び出しは KMS を呼び直す", async () => {
    const { signer: kms, sent, state } = fakeKms();
    state.fail = 1;
    await expect(kms.publicKey("a")).rejects.toThrow("KMSInternalException");
    expect(textOf(await kms.publicKey("a"))).toBe(`der:${keyArn("a")}`);
    expect(sent).toHaveLength(2);
  });

  it("署名の失敗はそのまま投げる", async () => {
    const { signer: kms, state } = fakeKms();
    state.fail = 1;
    await expect(kms.sign("a", new Uint8Array())).rejects.toThrow("KMSInternalException");
  });

  it("応答に署名や公開鍵が無ければ投げ、公開鍵は控えない", async () => {
    const { signer: kms, sent, state } = fakeKms();
    state.empty = true;
    await expect(kms.sign("a", new Uint8Array())).rejects.toThrow();
    await expect(kms.publicKey("a")).rejects.toThrow();
    state.empty = false;
    expect(textOf(await kms.publicKey("a"))).toBe(`der:${keyArn("a")}`);
    expect(sent).toHaveLength(3);
  });

  it("知らない枠は KMS を呼ばずに投げる", async () => {
    const { signer: kms, sent } = fakeKms();
    await expect(kms.sign("c", new Uint8Array())).rejects.toThrow();
    await expect(kms.publicKey("c")).rejects.toThrow();
    expect(sent).toEqual([]);
  });
});

describe("codeDigestOf", () => {
  it("認可コードの SHA-256 の 16 進", () => {
    expect(codeDigestOf("acme-code-value")).toBe(createHash("sha256").update("acme-code-value").digest("hex"));
  });
});

describe("createCodeMarks", () => {
  const digest = createHash("sha256").update("acme-code-value").digest("hex");
  const rowKeyOfCode = { pk: `GHCODE#${digest}`, sk: "GHCODE" };

  it("無ければ印の行を users の表へ書き、expire_at は used_at の 15 分後", async () => {
    const table = fakeTable();
    const codeMarks = createCodeMarks(table.db, createClock(() => NOW));
    expect(await codeMarks.markUsed("acme-code-value")).toBe("marked");
    expect(table.row("users", rowKeyOfCode)).toEqual({
      ...rowKeyOfCode,
      schema_version: 1,
      incarnation: expect.any(String),
      code_sha256: digest,
      used_at: new Date(NOW).toISOString(),
      expire_at: Math.floor(NOW / 1000) + 15 * 60,
    });
    expect(JSON.stringify(table.rows("users"))).not.toContain("acme-code-value");
  });

  it("行があれば already_used で、行を書き換えない", async () => {
    const table = fakeTable();
    let now = NOW;
    const codeMarks = createCodeMarks(table.db, createClock(() => now));
    await codeMarks.markUsed("acme-code-value");
    const first = table.row("users", rowKeyOfCode);
    now += 60_000;
    expect(await codeMarks.markUsed("acme-code-value")).toBe("already_used");
    expect(table.row("users", rowKeyOfCode)).toEqual(first);
    expect(await codeMarks.markUsed("acme-other-code")).toBe("marked");
  });

  it("表に届かなければ WriteUnavailableError を投げる", async () => {
    const table = fakeTable();
    table.failNext("unavailable");
    await expect(createCodeMarks(table.db, createClock(() => NOW)).markUsed("acme-code-value")).rejects.toBeInstanceOf(WriteUnavailableError);
    expect(table.rows("users")).toEqual([]);
  });
});

// 端点の処理に、口の中身（GitHub のクライアントと印の書き込み）を組んで通す
describe("token の端点と口の中身", () => {
  function wired(exchangeBody: (call: number) => unknown) {
    let exchanges = 0;
    const github = fakeGithub((url) =>
      url === "https://api.github.com/user" ? { status: 200, body: { id: GITHUB_ID } } : { status: 200, body: exchangeBody((exchanges += 1)) },
    );
    const table = fakeTable();
    const signing: SignerPort = {
      sign: async (_slot, message) => rsaSign("sha256", message, keyOf("a").privateKey),
      publicKey: async () => keyOf("a").der,
    };
    const app = setup(CONFIG, github.client, signing, createCodeMarks(table.db, createClock(() => NOW)));
    return { ...app, table, respond: () => app.call(tokenEvent()) };
  }

  it("同じ認可コードの 2 回目は、GitHub が成功を返しても ID token を出さない", async () => {
    const { respond, table } = wired(() => ({ access_token: GITHUB_ACCESS }));
    expect(bodyOf(await respond())["id_token"]).toEqual(expect.any(String));
    expectTokenError(await respond(), 400, "invalid_grant");
    expect(table.rows("users")).toHaveLength(1);
  });

  it.each([
    ["期限を過ぎた認可コード", "bad_verification_code", "invalid_grant"],
    ["合わないクライアントの認証", "incorrect_client_credentials", "invalid_client"],
  ])("GitHub が 200 と error で拒む%sには ID token を出さず、印の行を書かない", async (_name, error, expected) => {
    const { respond, table, lines } = wired(() => ({ error }));
    expectTokenError(await respond(), 400, expected);
    expect(table.rows("users")).toEqual([]);
    expect(lines.join("\n")).not.toContain("acme-secret-value");
  });
});

describe("defaultGithubIdpDeps", () => {
  // 送ったコマンドを控える、DynamoDB と KMS のクライアントの差し替え
  function wiredClients() {
    const sent: unknown[] = [];
    const send = async (command: { readonly input: unknown }): Promise<unknown> => {
      sent.push(command.input);
      return { PublicKey: new Uint8Array([1]) };
    };
    return { sent, clients: { dynamo: { send } as unknown as DynamoDBDocumentClient, kms: { send } as unknown as KMSClient } };
  }

  it("環境変数がそろえば設定を持ち、KMS の鍵と印の表を渡したクライアントで呼ぶ。組むだけでは何も呼ばない", async () => {
    const { sent, clients } = wiredClients();
    const deps = defaultGithubIdpDeps(ENV, clients);
    expect(deps.config).toEqual(CONFIG);
    expect(sent).toEqual([]);
    await deps.signer.publicKey("a");
    expect(sent).toEqual([{ KeyId: keyArn("a") }]);
    expect(await deps.marks.markUsed("acme-code-value")).toBe("marked");
    expect(JSON.stringify(sent[1])).toContain('"TableName":"acme-users"');
    expect(JSON.stringify(sent[1])).toContain(`GHCODE#${codeDigestOf("acme-code-value")}`);
  });

  it.each(Object.keys(ENV))("%s が欠ければ設定が null で、組んだ処理は 503 を返す", async (name) => {
    const { sent, clients } = wiredClients();
    const deps = defaultGithubIdpDeps({ ...ENV, [name]: undefined }, clients);
    expect(deps.config).toBeNull();
    // ログは標準出力へ出さずに控える
    const handle = createGithubIdpHandler({ ...deps, log: (context) => createLogger(context, () => {}) });
    const response = (await handle(eventOf("GET", DISCOVERY), {} as Context)) as APIGatewayProxyStructuredResultV2;
    expect(response.statusCode).toBe(503);
    expect(sent).toEqual([]);
  });
});
