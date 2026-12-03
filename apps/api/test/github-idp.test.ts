import { createHash, createPublicKey, generateKeyPairSync, sign as rsaSign, verify as rsaVerify, type KeyObject } from "node:crypto";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { githubPromptOf } from "../src/modules/github-idp/authorize.ts";
import { readGithubIdpConfig, type GithubIdpConfig } from "../src/modules/github-idp/config.ts";
import { jsonResponse, readParams, redirectResponse } from "../src/modules/github-idp/http.ts";
import { signIdToken, type IdTokenClaims } from "../src/modules/github-idp/id-token.ts";
import { createGithubIdpHandler, discoveryDocument } from "../src/modules/github-idp/index.ts";
import { publicJwkOf } from "../src/modules/github-idp/keys.ts";
import type { CodeMarkPort, ExchangeResult, GithubIdpDeps, GithubPort, ReadResult, SignerPort } from "../src/modules/github-idp/ports.ts";
import { bearerTokenOf } from "../src/modules/github-idp/userinfo.ts";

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

function setup(config: GithubIdpConfig | null = CONFIG, port: Partial<GithubPort> = {}, signerPort: SignerPort = signer) {
  const lines: string[] = [];
  let time = NOW;
  const deps: GithubIdpDeps = {
    config,
    github: { ...github, ...port },
    signer: signerPort,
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
