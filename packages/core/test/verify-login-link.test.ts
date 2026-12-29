import { FetchError } from "aws-jwt-verify/error";
import type { Fetcher } from "aws-jwt-verify/https";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createCognitoCheck, LOGIN_BIND_FRESH_MS, type AuthDeps, type AuthReaders, type CognitoBinding } from "../src/auth/authenticate.ts";
import { verifyLoginToLink } from "../src/auth/verify-login-link.ts";
import { createClock } from "../src/clock.ts";
import { createLogger } from "../src/log.ts";
import { fakeTable } from "./fakes/table.ts";

// つなぐログインの access token の照合（docs/nd-factory/detail/signin.md の「ログインをつなぐ」）。
// IdP と表には触れない。Cognito の公開鍵は差し替えた取り手が返し、鍵と token はテストの中で作った作り物にする

const NOW = Date.parse("2026-11-21T03:04:05.000Z");
const NOW_SEC = NOW / 1000;
const clock = createClock(() => NOW);

const POOL = "us-west-2_EXAMPLE";
const CLIENT = "acmeclient";
const ISSUER = `https://cognito-idp.us-west-2.amazonaws.com/${POOL}`;
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWKS = { keys: [{ ...rsa.publicKey.export({ format: "jwk" }), kid: "kid-1", alg: "RS256", use: "sig" }] };

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

function cognitoToken(over: Record<string, unknown> = {}, key: KeyObject = rsa.privateKey): string {
  const sub = typeof over["sub"] === "string" ? over["sub"] : "link-sub-1";
  const payload: Record<string, unknown> = { sub, username: `github_${sub}`, iss: ISSUER, client_id: CLIENT, token_use: "access", auth_time: NOW_SEC - 30, origin_jti: `session-${sub}`, iat: NOW_SEC, exp: NOW_SEC + 600, ...over };
  for (const [k, v] of Object.entries(payload)) if (v === undefined) delete payload[k];
  const input = `${b64({ alg: "RS256", kid: "kid-1", typ: "JWT" })}.${b64(payload)}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`;
}

function fakeFetcher(mode: "ok" | "fail" = "ok"): Fetcher {
  return {
    async fetch(uri) {
      if (mode === "fail") throw new FetchError(uri, "Response time-out (after 3000 ms.)");
      return new TextEncoder().encode(JSON.stringify(JWKS)).buffer as ArrayBuffer;
    },
  };
}

type Identity = Awaited<ReturnType<AuthReaders["cognitoIdentity"]>>;

type World = {
  // 利用者プールの利用者（username → 結果）。無ければ既定の GitHub の利用者（link-sub-1、メールアドレスは大文字を含む検証済み）
  identities?: Readonly<Record<string, Identity>>;
  // 対応の行がある主体（sub → 行）。無ければ結んでいない
  bindings?: Readonly<Record<string, CognitoBinding>>;
  fail?: Error;
  failIdentity?: Error;
};

const GITHUB_USER: NonNullable<Identity> = { cognitoSub: "link-sub-1", idp: "github", subject: "gh-1001", email: "Ops.Admin@Example.COM", emailVerified: true };

function setup(world: World = {}, opts: { fetcher?: Fetcher; cognito?: "none" } = {}) {
  const lines: string[] = [];
  const readers: AuthReaders = {
    async userOfSubject(sub) {
      if (world.fail !== undefined) throw world.fail;
      return world.bindings?.[sub] ?? null;
    },
    async loginState() {
      return { binding: null, revocation: null };
    },
    async cognitoIdentity(username) {
      if (world.failIdentity !== undefined) throw world.failIdentity;
      return world.identities !== undefined ? (world.identities[username] ?? null) : username === "github_link-sub-1" ? GITHUB_USER : null;
    },
    async delegation() {
      return null;
    },
    async mission() {
      return null;
    },
    async machine() {
      return null;
    },
    async connectedSession() {
      return null;
    },
  };
  const deps: AuthDeps = {
    cognito: opts.cognito === "none" ? null : createCognitoCheck({ userPoolId: POOL, clientId: CLIENT }, { fetcher: opts.fetcher ?? fakeFetcher() }),
    webhookSecret: null,
    readers,
    db: fakeTable().db,
    seatsOf: async () => [],
    clock,
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, (line) => lines.push(line)),
  };
  return { deps, lines };
}

// 流れの行の created_at を秒に切り捨てた値（流れを始めたとき）
const STARTED_AT = NOW_SEC - 120;
const expected = { idp: "github", startedAt: STARTED_AT } as const;

const INVALID = { ok: false, reason: "link_invalid" } as const;

describe("verifyLoginToLink: つなぐ主体を得る", () => {
  it("検証を通った新しいサインインの主体を、表示の名前（小文字のメールアドレス）と検証済みの印とともに返す", async () => {
    const { deps } = setup();
    await expect(verifyLoginToLink(cognitoToken(), expected, deps)).resolves.toEqual({
      ok: true,
      login: {
        cognitoSub: "link-sub-1",
        username: "github_link-sub-1",
        sessionId: "session-link-sub-1",
        idp: "github",
        subject: "gh-1001",
        authTime: NOW_SEC - 30,
        accountLabel: "ops.admin@example.com",
        emailVerified: true,
      },
      accountLabel: "ops.admin@example.com",
      emailVerified: true,
    });
  });

  it("検証済みでないメールアドレスは、検証済みでない印のまま返す（真と偽の両方）", async () => {
    const unverified = { ...GITHUB_USER, emailVerified: false };
    const { deps } = setup({ identities: { "github_link-sub-1": unverified } });
    await expect(verifyLoginToLink(cognitoToken(), expected, deps)).resolves.toMatchObject({ ok: true, accountLabel: "ops.admin@example.com", emailVerified: false });
  });

  it("メールアドレスの前後の空白を除き、小文字へそろえる", async () => {
    const { deps } = setup({ identities: { "github_link-sub-1": { ...GITHUB_USER, email: "  Ops.Admin@Example.COM \n" } } });
    await expect(verifyLoginToLink(cognitoToken(), expected, deps)).resolves.toMatchObject({ ok: true, accountLabel: "ops.admin@example.com" });
  });

  it("結ぶことはしない（表へ書かず、読みだけ）", async () => {
    const { deps } = setup();
    const transact = vi.spyOn(deps.db, "transactWrite");
    await verifyLoginToLink(cognitoToken(), expected, deps);
    expect(transact).not.toHaveBeenCalled();
  });
});

describe("verifyLoginToLink: link_invalid（流れを外れた戻り）", () => {
  it("サインインの時刻が流れを始めた秒より前なら断ち、ちょうどなら通す（Cognito の既存のブラウザーセッションの戻りを通さない）", async () => {
    const { deps } = setup();
    await expect(verifyLoginToLink(cognitoToken({ auth_time: STARTED_AT - 1 }), expected, deps)).resolves.toEqual(INVALID);
    await expect(verifyLoginToLink(cognitoToken({ auth_time: STARTED_AT }), expected, deps)).resolves.toMatchObject({ ok: true });
    await expect(verifyLoginToLink(cognitoToken({ auth_time: STARTED_AT + 1 }), expected, deps)).resolves.toMatchObject({ ok: true });
  });

  it("サインインが LOGIN_BIND_FRESH_MS より古ければ、流れの開始の後でも断つ", async () => {
    const { deps } = setup();
    const long = { idp: "github", startedAt: NOW_SEC - 3600 } as const;
    await expect(verifyLoginToLink(cognitoToken({ auth_time: (NOW - LOGIN_BIND_FRESH_MS - 1000) / 1000 }), long, deps)).resolves.toEqual(INVALID);
    await expect(verifyLoginToLink(cognitoToken({ auth_time: (NOW - LOGIN_BIND_FRESH_MS) / 1000 }), long, deps)).resolves.toMatchObject({ ok: true });
  });

  it.each([
    ["期限切れ", { exp: NOW_SEC - 1 }],
    ["別のクライアント", { client_id: "other-client" }],
    ["id token", { token_use: "id" }],
    ["username が無い", { username: undefined }],
  ])("検証に外れた token（%s）は、理由によらず link_invalid", async (_name, over) => {
    const { deps } = setup();
    await expect(verifyLoginToLink(cognitoToken(over), expected, deps)).resolves.toEqual(INVALID);
  });

  it("署名の違う token・形の違う token・Cognito の設定が無い環境は link_invalid", async () => {
    const { deps } = setup();
    await expect(verifyLoginToLink(cognitoToken({}, otherRsa.privateKey), expected, deps)).resolves.toEqual(INVALID);
    await expect(verifyLoginToLink("a.b.c", expected, deps)).resolves.toEqual(INVALID);
    await expect(verifyLoginToLink("", expected, deps)).resolves.toEqual(INVALID);
    await expect(verifyLoginToLink(cognitoToken(), expected, setup({}, { cognito: "none" }).deps)).resolves.toEqual(INVALID);
  });

  it("利用者プールに利用者が無いか、別の sub が返れば link_invalid（外したログインの古い token・作り直された利用者）", async () => {
    const { deps } = setup({ identities: { "github_link-sub-1": null } });
    await expect(verifyLoginToLink(cognitoToken(), expected, deps)).resolves.toEqual(INVALID);
    const recreated = setup({ identities: { "github_link-sub-1": { ...GITHUB_USER, cognitoSub: "link-sub-other" } } });
    await expect(verifyLoginToLink(cognitoToken(), expected, recreated.deps)).resolves.toEqual(INVALID);
  });

  it("利用者プールの利用者が選んだ IdP と違えば link_invalid", async () => {
    const { deps } = setup();
    await expect(verifyLoginToLink(cognitoToken(), { idp: "google", startedAt: STARTED_AT }, deps)).resolves.toEqual(INVALID);
  });

  it("選んだ IdP と違うことは、既に結んだことより先に照合する（両方に当たれば link_invalid。選び直しの案内を出さない）", async () => {
    const { deps } = setup({ bindings: { "link-sub-1": { userId: "usr_01890a5d-ac96-774b-bcce-000000000001", boundAuthTime: "2026-11-20T00:00:00.000Z" } } });
    await expect(verifyLoginToLink(cognitoToken(), { idp: "google", startedAt: STARTED_AT }, deps)).resolves.toEqual(INVALID);
  });
});

describe("verifyLoginToLink: 結んである主体（#720 のログインの移し）", () => {
  const OWNER = "usr_01890a5d-ac96-774b-bcce-000000000001";
  it("対応の行がある主体は断らず、結んである利用者を owner に返す（今の利用者か・移せるかは呼び手が決める）", async () => {
    const { deps } = setup({ bindings: { "link-sub-1": { userId: OWNER, boundAuthTime: "2026-11-20T00:00:00.000Z" } } });
    await expect(verifyLoginToLink(cognitoToken(), expected, deps)).resolves.toMatchObject({ ok: true, owner: OWNER, accountLabel: "ops.admin@example.com" });
  });

  it("結んでいない主体は owner を持たない", async () => {
    const { deps } = setup();
    const verdict = await verifyLoginToLink(cognitoToken(), expected, deps);
    expect(verdict.ok && Object.hasOwn(verdict, "owner")).toBe(false);
  });

  it("結んである主体でも、メールアドレスが無ければ account_unidentifiable（移す前に、だれのアカウントかを確かめられない）", async () => {
    const { deps } = setup({
      identities: { "github_link-sub-1": { ...GITHUB_USER, email: null } },
      bindings: { "link-sub-1": { userId: OWNER, boundAuthTime: "2026-11-20T00:00:00.000Z" } },
    });
    await expect(verifyLoginToLink(cognitoToken(), expected, deps)).resolves.toEqual({ ok: false, reason: "account_unidentifiable" });
  });
});

describe("verifyLoginToLink: account_unidentifiable", () => {
  it.each([
    ["属性 email が無い", null],
    ["属性 email が空", ""],
    ["属性 email が空白だけ", " \t "],
  ])("%s ときは、ほかの照合を通っていても account_unidentifiable（確定へ進めない）", async (_name, email) => {
    const { deps } = setup({ identities: { "github_link-sub-1": { ...GITHUB_USER, email } } });
    await expect(verifyLoginToLink(cognitoToken(), expected, deps)).resolves.toEqual({ ok: false, reason: "account_unidentifiable" });
  });

  it("メールアドレスが無くても、流れを外れた戻りは link_invalid（account_unidentifiable にしない）", async () => {
    const { deps } = setup({ identities: { "github_link-sub-1": { ...GITHUB_USER, email: null } } });
    await expect(verifyLoginToLink(cognitoToken({ auth_time: STARTED_AT - 1 }), expected, deps)).resolves.toEqual(INVALID);
    await expect(verifyLoginToLink(cognitoToken(), { idp: "google", startedAt: STARTED_AT }, deps)).resolves.toEqual(INVALID);
  });
});

describe("verifyLoginToLink: unavailable", () => {
  const UNAVAILABLE = { ok: false, reason: "unavailable" } as const;

  it("IdP の公開鍵を取れなければ unavailable（link_invalid にしない）", async () => {
    const { deps } = setup({}, { fetcher: fakeFetcher("fail") });
    await expect(verifyLoginToLink(cognitoToken(), expected, deps)).resolves.toEqual(UNAVAILABLE);
  });

  it("対応の行の読みか利用者プールの読みが失敗すれば unavailable", async () => {
    await expect(verifyLoginToLink(cognitoToken(), expected, setup({ fail: new Error("表に届かない") }).deps)).resolves.toEqual(UNAVAILABLE);
    await expect(verifyLoginToLink(cognitoToken(), expected, setup({ failIdentity: new Error("利用者プールに届かない") }).deps)).resolves.toEqual(UNAVAILABLE);
  });
});

describe("verifyLoginToLink: ログ", () => {
  it("token・メールアドレス・username をログに出さない", async () => {
    const { deps, lines } = setup({ identities: { "github_link-sub-1": { ...GITHUB_USER, email: null } } });
    const token = cognitoToken();
    await verifyLoginToLink(token, expected, deps);
    await verifyLoginToLink(token, { idp: "google", startedAt: STARTED_AT }, deps);
    await verifyLoginToLink(cognitoToken({}, otherRsa.privateKey), expected, deps);
    const text = lines.join("\n");
    expect(text).not.toContain(token);
    expect(text).not.toContain("github_link-sub-1");
    expect(text).not.toContain("Example.COM");
    expect(text).not.toContain("example.com");
  });
});
