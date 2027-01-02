import { ACCESS_TOKEN_LIFETIME_MS, REFRESH_TOKEN_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import { FetchError } from "aws-jwt-verify/error";
import type { Fetcher } from "aws-jwt-verify/https";
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  authenticate,
  createCognitoCheck,
  DELEGATION_TOUCH_MS,
  idempotencyPrincipalKey,
  LOGIN_BIND_FRESH_MS,
  SESSION_DELETE_EXPIRED_GRACE_MS,
  SESSION_REVOKED_KEEP_MARGIN_MS,
  SESSION_REVOKED_KEEP_MS,
  type AuthDeps,
  type AuthReaders,
  type CognitoBinding,
  type DelegationRecord,
  type InboundRequest,
  type MachineRecord,
  type MissionRecord,
  type Principal,
} from "../src/auth/authenticate.ts";
import { createClock } from "../src/clock.ts";
import type { Id } from "../src/ids.ts";
import { createLogger } from "../src/log.ts";
import { fakeTable } from "./fakes/table.ts";

// IdP と表には触れない。Cognito の公開鍵は差し替えた取り手が返し、鍵と token はテストの中で作った作り物にする。
// 時刻は注入した時計の NOW を使う。実時刻も NOW に止め、注入した時計と実時刻が違うときの照らしは個別に実時刻をずらして確かめる

const NOW = Date.parse("2026-11-21T03:04:05.000Z");
const clock = createClock(() => NOW);
const NOW_SEC = NOW / 1000;

describe("セッションの取り消しの行を残す長さ（#108）", () => {
  it("サインインの直後に取り消しても、行は最後の access token の期限に猶予を足した時刻の 1 秒前より後まで残る", () => {
    // 取り消しがサインインと同じ時刻のとき、取り消しの時刻から数える行の期限は最も早い
    const signedInAt = NOW;
    const revokedAt = signedInAt;
    const lastExp = signedInAt + REFRESH_TOKEN_LIFETIME_MS + ACCESS_TOKEN_LIFETIME_MS;
    expect(revokedAt + SESSION_REVOKED_KEEP_MS).toBeGreaterThan(lastExp + SESSION_DELETE_EXPIRED_GRACE_MS - 1000);
  });

  it("行を残す長さは 2 つの寿命と猶予と余裕の和（61 日 15 分）", () => {
    expect(REFRESH_TOKEN_LIFETIME_MS).toBe(30 * 86_400_000);
    expect(ACCESS_TOKEN_LIFETIME_MS).toBe(15 * 60_000);
    expect(SESSION_REVOKED_KEEP_MARGIN_MS).toBe(86_400_000);
    expect(SESSION_REVOKED_KEEP_MS).toBe(REFRESH_TOKEN_LIFETIME_MS + ACCESS_TOKEN_LIFETIME_MS + SESSION_DELETE_EXPIRED_GRACE_MS + SESSION_REVOKED_KEEP_MARGIN_MS);
    expect(SESSION_REVOKED_KEEP_MS).toBe(5_271_300_000);
  });
});

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});

const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as `${K}_${string}`;

const USER = id("usr", 1);
const DELEGATION = id("dlg", 2);
const TEAM = id("team", 3);
const MACHINE = id("mch", 4);
const SESSION = id("ses", 5);
const PROJECT = id("prj", 6);
const PREP = "prep-acme-1";

const UNAUTHORIZED = { ok: false, reason: "unauthorized" } as const;
const SESSION_ENDED = { ok: false, reason: "session_ended" } as const;
const UNAVAILABLE = { ok: false, reason: "unavailable" } as const;

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const newSecret = (): string => randomBytes(32).toString("base64url");
const iso = (ms: number): string => new Date(ms).toISOString();

// Cognito の作り物

const POOL = "us-west-2_EXAMPLE";
const CLIENT = "acmeclient";
const ISSUER = `https://cognito-idp.us-west-2.amazonaws.com/${POOL}`;
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWKS = { keys: [{ ...rsa.publicKey.export({ format: "jwk" }), kid: "kid-1", alg: "RS256", use: "sig" }] };

function cognitoToken(over: Record<string, unknown> = {}, opts: { key?: KeyObject; kid?: string } = {}): string {
  const sub = typeof over["sub"] === "string" ? over["sub"] : "cognito-sub-1";
  const payload: Record<string, unknown> = { sub, username: `google_${sub}`, iss: ISSUER, client_id: CLIENT, token_use: "access", auth_time: NOW_SEC - 60, origin_jti: `session-${sub}`, iat: NOW_SEC, exp: NOW_SEC + 600, ...over };
  for (const [k, v] of Object.entries(payload)) if (v === undefined) delete payload[k];
  const input = `${b64({ alg: "RS256", kid: opts.kid ?? "kid-1", typ: "JWT" })}.${b64(payload)}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), opts.key ?? rsa.privateKey).toString("base64url")}`;
}

function fakeFetcher(mode: "ok" | "fail" = "ok"): Fetcher & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async fetch(uri) {
      calls.push(uri);
      if (mode === "fail") throw new FetchError(uri, "Response time-out (after 3000 ms.)");
      return new TextEncoder().encode(JSON.stringify(JWKS)).buffer as ArrayBuffer;
    },
  };
}

// Ed25519 の作り物（Cognito でない JWT の形の token）

const ed = generateKeyPairSync("ed25519");

function signedToken(payload: Record<string, unknown>): string {
  const input = `${b64({ alg: "EdDSA", typ: "JWT" })}.${b64(payload)}`;
  return `${input}.${sign(null, Buffer.from(input), ed.privateKey).toString("base64url")}`;
}

// 委任の行と委任の使った時刻の行（偽の表に置く）。行の世代は作り物の値
const DELEGATION_KEY = { pk: `USER#${USER}`, sk: `DELEGATION#${DELEGATION}` };
const USED_KEY = { pk: `USER#${USER}`, sk: `DELEGATION_USED#${DELEGATION}` };
const DELEGATION_INCARNATION = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const USED_INCARNATION = "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
const delegationRowOf = (version: number) => ({ ...DELEGATION_KEY, schema_version: 1, version, incarnation: DELEGATION_INCARNATION, delegation_id: DELEGATION, user_id: USER });
const usedRowOf = (lastUsedAt: string) => ({ ...USED_KEY, schema_version: 1, version: 1, incarnation: USED_INCARNATION, delegation_id: DELEGATION, user_id: USER, last_used_at: lastUsedAt });

// 読み手の作り物

type World = {
  delegation?: DelegationRecord | null;
  // 表の委任の行の version（既定は読んだ値と同じ 1。2 にすると、認証の読みの後に delegations.revoke が確定したことになる）
  delegationRowVersion?: number;
  // 表の委任の使った時刻の行の last_used_at（無ければ行が無い）
  usedAt?: string;
  // 委任した人が今持つ席の数（既定は 1。0 にすると、委任した人が席を失ったことになる）
  seats?: number;
  machine?: MachineRecord | null;
  mission?: MissionRecord | readonly MissionRecord[] | null;
  fail?: Error;
  // 結んだ主体（cognito-sub-1）の対応の行の bound_auth_time
  boundAuthTime?: string;
  // cognito-sub-1 以外の主体の対応の行。無ければ結んでいない
  bindings?: Readonly<Record<string, CognitoBinding>>;
  // セッションの取り消しの行（<sub>#<origin_jti> ごとの revoked_at）
  revoked?: Readonly<Record<string, string>>;
};

function readers(world: World): AuthReaders {
  const guard = () => {
    if (world.fail !== undefined) throw world.fail;
  };
  const bindingOf = (sub: string): CognitoBinding | null => (sub === "cognito-sub-1" ? { userId: USER, boundAuthTime: world.boundAuthTime ?? iso(NOW - 86_400_000) } : (world.bindings?.[sub] ?? null));
  return {
    async userOfSubject(sub) {
      guard();
      return bindingOf(sub);
    },
    async loginState(sub, sessionId) {
      guard();
      const revokedAt = world.revoked?.[`${sub}#${sessionId}`];
      return { binding: bindingOf(sub), revocation: revokedAt === undefined ? null : { revokedAt } };
    },
    // 利用者プールの作り物: username は google_<sub>。利用者の無い主体（cognito-sub-missing）は null、
    // 作り直された主体（cognito-sub-recreated）は別の sub を返す
    async cognitoIdentity(username) {
      guard();
      const sub = username.replace(/^google_/, "");
      if (sub === "cognito-sub-missing") return null;
      // メールアドレスは、sub に noemail を含めば無し、blank を含めば空白だけ、ほかは大文字を含む値にする。unverified を含めば検証済みでない
      const email = sub.includes("noemail") ? null : sub.includes("blank") ? "   " : `${sub}@Example.COM`;
      return { cognitoSub: sub === "cognito-sub-recreated" ? "cognito-sub-other" : sub, idp: "google", subject: `g-${sub}`, email, emailVerified: !sub.includes("unverified") };
    },
    async delegation() {
      guard();
      return world.delegation ?? null;
    },
    async mission() {
      guard();
      return world.mission == null ? null : [world.mission].flat();
    },
    async machine() {
      guard();
      return world.machine ?? null;
    },
    async connectedSession(userId, connectionId) {
      guard();
      return userId === USER && connectionId === CONNECTION ? SESSION : null;
    },
  };
}

function setup(world: World = {}, opts: { fetcher?: Fetcher; webhookSecret?: string | null } = {}) {
  const lines: string[] = [];
  const r = readers(world);
  const table = fakeTable();
  if (world.delegation != null) table.seed("users", delegationRowOf(world.delegationRowVersion ?? 1));
  if (world.usedAt !== undefined) table.seed("users", usedRowOf(world.usedAt));
  const deps: AuthDeps = {
    cognito: createCognitoCheck({ userPoolId: POOL, clientId: CLIENT }, { fetcher: opts.fetcher ?? fakeFetcher() }),
    webhookSecret: opts.webhookSecret === undefined ? "acme-webhook-secret" : opts.webhookSecret,
    readers: r,
    db: table.db,
    seatsOf: async () => Array.from({ length: world.seats ?? 1 }, () => ({ teamId: TEAM, role: "member" })),
    clock,
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, (line) => lines.push(line)),
  };
  return { deps, lines, table };
}

/** 手元の Chrome のつないだタブの印の値 */
const CONNECTION = `bcn_${"0".repeat(8)}-0000-7000-8000-${"0".repeat(12)}`;
const req = (endpoint: InboundRequest["endpoint"], token: string | null, operation = "projects.get"): InboundRequest => ({ endpoint, operation, token });

// 委任の token と行
function delegationFixture(over: Partial<DelegationRecord> = {}) {
  const secret = newSecret();
  const token = `ndfd_${USER}.${DELEGATION}.${secret}`;
  const record: DelegationRecord = {
    secretSha256: sha256(secret),
    expiresAt: iso(NOW + 7 * 86_400_000),
    revokedAt: null,
    scope: { projectIds: [PROJECT], operations: "read" },
    clientName: "acme-agent",
    expireAt: null,
    // 読んだ委任の行に保存してあった version と incarnation（偽の表の委任の行と同じ）
    stored: { version: { kind: "value", value: 1 }, incarnation: { kind: "value", value: DELEGATION_INCARNATION } },
    ...over,
  };
  return { token, secret, record };
}

function machineFixture(over: Partial<MachineRecord> = {}) {
  const secret = newSecret();
  return { token: `ndfm_${USER}.${MACHINE}.${secret}`, secret, record: { secretSha256: sha256(secret), expiresAt: iso(NOW + 86_400_000), revokedAt: null, ...over } };
}

// 結んだ主体（cognito-sub-1）の人の主体。boundAuthTime は対応の行の値、authTime は要求の token の auth_time
const HUMAN = { kind: "human", userId: USER, cognitoSub: "cognito-sub-1", sessionId: "session-cognito-sub-1", boundAuthTime: iso(NOW - 86_400_000), authTime: NOW_SEC - 60 } as const;

describe("authenticate: 人（Cognito の access token）", () => {
  it("署名・発行元・client_id・token_use・期限が合えば人に決まる", async () => {
    const fetcher = fakeFetcher();
    const { deps } = setup({}, { fetcher });
    await expect(authenticate(req("user", cognitoToken()), deps)).resolves.toEqual({ ok: true, principal: HUMAN, sessionRevokedAt: null });
    expect(fetcher.calls).toEqual([`${ISSUER}/.well-known/jwks.json`]);
  });

  it("公開鍵は控えから使い、2 回目の要求で取り直さない", async () => {
    const fetcher = fakeFetcher();
    const { deps } = setup({}, { fetcher });
    await authenticate(req("user", cognitoToken()), deps);
    await authenticate(req("user", cognitoToken()), deps);
    expect(fetcher.calls).toHaveLength(1);
  });

  it.each([
    ["期限切れ", cognitoToken({ exp: NOW_SEC - 1 })],
    ["期限の時刻ちょうど", cognitoToken({ exp: NOW_SEC })],
    ["exp が無い", cognitoToken({ exp: undefined })],
    ["exp が文字列", cognitoToken({ exp: String(NOW_SEC + 600) })],
    ["nbf が先", cognitoToken({ nbf: NOW_SEC + 60 })],
    ["別のクライアント", cognitoToken({ client_id: "other-client" })],
    ["id token", cognitoToken({ token_use: "id" })],
    ["別の発行元", cognitoToken({ iss: "https://cognito-idp.us-west-2.amazonaws.com/us-west-2_OTHER" })],
    ["署名の違い", cognitoToken({}, { key: otherRsa.privateKey })],
    ["知らない kid", cognitoToken({}, { kid: "kid-unknown" })],
    ["形の違い", "a.b.c"],
  ])("%s は理由によらず同じ unauthorized", async (_label, token) => {
    const { deps } = setup();
    await expect(authenticate(req("user", token), deps)).resolves.toEqual(UNAUTHORIZED);
  });

  // 現状固定: 内訳はログにだけ出る。照らしの順も含めて固定する
  it.each([
    ["sub が空", { sub: "" }, "shape"],
    ["exp が無い", { exp: undefined }, "shape"],
    ["exp が文字列", { exp: String(NOW_SEC + 600) }, "shape"],
    ["期限の時刻ちょうど", { exp: NOW_SEC }, "expired"],
    ["nbf の形の違いは期限切れより先", { exp: NOW_SEC, nbf: "x" }, "shape"],
    ["nbf が文字列", { nbf: String(NOW_SEC) }, "shape"],
    ["nbf が先", { nbf: NOW_SEC + 1 }, "expired"],
    ["nbf が先なら username の形より先", { nbf: NOW_SEC + 1, username: "" }, "expired"],
    ["username が空", { username: "" }, "shape"],
    ["auth_time が文字列", { auth_time: String(NOW_SEC) }, "shape"],
    ["origin_jti が空", { origin_jti: "" }, "shape"],
    ["発行元が無い", { iss: undefined }, "shape"],
    ["別の発行元", { iss: "https://issuer.example.com" }, "endpoint"],
  ])("照らしに外れた内訳: %s", async (_label, over, fault) => {
    const check = createCognitoCheck({ userPoolId: POOL, clientId: CLIENT }, { fetcher: fakeFetcher() });
    await expect(check(cognitoToken(over), NOW, 0)).resolves.toEqual({ ok: false, reason: "unauthorized", fault });
  });

  it("nbf がちょうど今か無い token は通り、照らした項目だけを返す", async () => {
    const check = createCognitoCheck({ userPoolId: POOL, clientId: CLIENT }, { fetcher: fakeFetcher() });
    const value = { sub: "cognito-sub-1", username: "google_cognito-sub-1", authTime: NOW_SEC - 60, originJti: "session-cognito-sub-1" };
    for (const over of [{}, { nbf: NOW_SEC }]) await expect(check(cognitoToken(over), NOW, 0)).resolves.toEqual({ ok: true, value });
    await expect(check(cognitoToken({ exp: NOW_SEC - 59 }), NOW, 60_000)).resolves.toEqual({ ok: true, value });
  });

  it("対応の行が無い主体は sessions.create にだけ、まだ結んでいない人として渡り、ほかの操作は session_ended", async () => {
    const { deps } = setup();
    const token = cognitoToken({ sub: "cognito-sub-new" });
    // IdP の主体は本文から採らず、検証した username で利用者プールを引いて得る
    await expect(authenticate(req("user", token, "sessions.create"), deps)).resolves.toEqual({
      ok: true,
      principal: { kind: "newcomer", login: { cognitoSub: "cognito-sub-new", username: "google_cognito-sub-new", sessionId: "session-cognito-sub-new", idp: "google", subject: "g-cognito-sub-new", authTime: NOW_SEC - 60, accountLabel: "cognito-sub-new@example.com", emailVerified: true } },
      sessionRevokedAt: null,
    });
    for (const operation of ["users.get", "projects.get", "sessions.delete", "logins.create"]) {
      await expect(authenticate(req("user", token, operation), deps)).resolves.toEqual(SESSION_ENDED);
    }
    // 結んだ主体は sessions.create でも人
    await expect(authenticate(req("user", cognitoToken(), "sessions.create"), deps)).resolves.toEqual({ ok: true, principal: HUMAN, sessionRevokedAt: null });
    // 検証に外れた token は、同じ行の状態でも session_ended でなく unauthorized
    await expect(authenticate(req("user", cognitoToken({ sub: "cognito-sub-new", exp: NOW_SEC - 1 }), "sessions.create"), deps)).resolves.toEqual(UNAUTHORIZED);
    await expect(authenticate(req("user", cognitoToken({ sub: "cognito-sub-new", exp: NOW_SEC - 1 }), "users.get"), deps)).resolves.toEqual(UNAUTHORIZED);
    await expect(authenticate(req("user", cognitoToken({ sub: "cognito-sub-new" }, { key: otherRsa.privateKey }), "users.get"), deps)).resolves.toEqual(UNAUTHORIZED);
  });

  it("まだ結んでいない人の表示の名前は、メールアドレスの前後の空白を除いて小文字へそろえた値で、無いか空白だけなら null（結ぶのは止めない）", async () => {
    const { deps } = setup();
    const loginOf = async (sub: string) => {
      const result = await authenticate(req("user", cognitoToken({ sub }), "sessions.create"), deps);
      if (!result.ok || result.principal.kind !== "newcomer") throw new Error("まだ結んでいない人になるはず");
      return result.principal.login;
    };
    await expect(loginOf("Cognito-Sub-Upper")).resolves.toMatchObject({ accountLabel: "cognito-sub-upper@example.com", emailVerified: true });
    await expect(loginOf("cognito-sub-noemail")).resolves.toMatchObject({ accountLabel: null, emailVerified: true });
    await expect(loginOf("cognito-sub-blank")).resolves.toMatchObject({ accountLabel: null });
    // 検証済みでないメールアドレスは、検証済みでないまま持つ（招待の照合が読む）
    await expect(loginOf("cognito-sub-unverified")).resolves.toMatchObject({ accountLabel: "cognito-sub-unverified@example.com", emailVerified: false });
  });

  it("まだ結んでいない人は新しいサインインに限り、利用者プールに利用者が無いか別の sub が返れば unauthorized", async () => {
    const { deps } = setup();
    const stale = cognitoToken({ sub: "cognito-sub-new", auth_time: (NOW - LOGIN_BIND_FRESH_MS - 1000) / 1000 });
    await expect(authenticate(req("user", stale, "sessions.create"), deps)).resolves.toEqual(UNAUTHORIZED);
    const fresh = cognitoToken({ sub: "cognito-sub-new", auth_time: (NOW - LOGIN_BIND_FRESH_MS) / 1000 });
    await expect(authenticate(req("user", fresh, "sessions.create"), deps)).resolves.toMatchObject({ ok: true, principal: { kind: "newcomer" } });
    await expect(authenticate(req("user", cognitoToken({ sub: "cognito-sub-missing" }), "sessions.create"), deps)).resolves.toEqual(UNAUTHORIZED);
    await expect(authenticate(req("user", cognitoToken({ sub: "cognito-sub-recreated" }), "sessions.create"), deps)).resolves.toEqual(UNAUTHORIZED);
    // username・auth_time・origin_jti の無い token は形の違い
    await expect(authenticate(req("user", cognitoToken({ username: undefined })), deps)).resolves.toEqual(UNAUTHORIZED);
    await expect(authenticate(req("user", cognitoToken({ origin_jti: undefined })), deps)).resolves.toEqual(UNAUTHORIZED);
    await expect(authenticate(req("user", cognitoToken({ origin_jti: "" })), deps)).resolves.toEqual(UNAUTHORIZED);
    await expect(authenticate(req("user", cognitoToken({ origin_jti: 1 })), deps)).resolves.toEqual(UNAUTHORIZED);
    await expect(authenticate(req("user", cognitoToken({ auth_time: undefined })), deps)).resolves.toEqual(UNAUTHORIZED);
  });

  it("auth_time が対応の行の bound_auth_time より前の token は session_ended で、同じ時刻と後は人", async () => {
    const bound = NOW - 30_000;
    const { deps } = setup({ boundAuthTime: iso(bound) });
    for (const operation of ["users.get", "sessions.create", "sessions.delete"]) {
      await expect(authenticate(req("user", cognitoToken({ auth_time: bound / 1000 - 1 }), operation), deps)).resolves.toEqual(SESSION_ENDED);
    }
    await expect(authenticate(req("user", cognitoToken({ auth_time: bound / 1000 })), deps)).resolves.toEqual({
      ok: true,
      principal: { ...HUMAN, boundAuthTime: iso(bound), authTime: bound / 1000 },
      sessionRevokedAt: null,
    });
    // 既にある利用者がサインインし直した token は、結んだ時刻より後の authTime を持つ
    await expect(authenticate(req("user", cognitoToken({ auth_time: bound / 1000 + 20 }), "sessions.create"), deps)).resolves.toEqual({
      ok: true,
      principal: { ...HUMAN, boundAuthTime: iso(bound), authTime: bound / 1000 + 20 },
      sessionRevokedAt: null,
    });
  });

  it("セッションの取り消しの行があれば、対応の行によらず session_ended で、sessions.delete だけは通って revoked_at を持つ", async () => {
    const revokedAt = iso(NOW - 10_000);
    const { deps } = setup({ revoked: { "cognito-sub-1#session-cognito-sub-1": revokedAt, "cognito-sub-new#session-cognito-sub-new": revokedAt } });
    for (const operation of ["users.get", "sessions.create", "logins.delete"]) {
      await expect(authenticate(req("user", cognitoToken(), operation), deps)).resolves.toEqual(SESSION_ENDED);
      await expect(authenticate(req("user", cognitoToken({ sub: "cognito-sub-new" }), operation), deps)).resolves.toEqual(SESSION_ENDED);
    }
    await expect(authenticate(req("user", cognitoToken(), "sessions.delete"), deps)).resolves.toEqual({ ok: true, principal: HUMAN, sessionRevokedAt: revokedAt });
    // 同じ sub の別のセッション（別の origin_jti）は断たない
    await expect(authenticate(req("user", cognitoToken({ origin_jti: "session-other" })), deps)).resolves.toEqual({ ok: true, principal: { ...HUMAN, sessionId: "session-other" }, sessionRevokedAt: null });
    // 取り消しの行が無ければ sessions.delete の sessionRevokedAt は null
    await expect(authenticate(req("user", cognitoToken({ origin_jti: "session-other" }), "sessions.delete"), deps)).resolves.toEqual({ ok: true, principal: { ...HUMAN, sessionId: "session-other" }, sessionRevokedAt: null });
    // 取り消しの行があっても、検証に外れた token は unauthorized
    await expect(authenticate(req("user", cognitoToken({}, { key: otherRsa.privateKey })), deps)).resolves.toEqual(UNAUTHORIZED);
  });

  it("期限を過ぎた token は sessions.delete だけ exp から猶予の内で通り、猶予を越えるかほかの操作なら unauthorized", async () => {
    const { deps } = setup();
    const graceSec = SESSION_DELETE_EXPIRED_GRACE_MS / 1000;
    // 猶予の終わりの 1 秒前は通り、1 秒後は断つ
    await expect(authenticate(req("user", cognitoToken({ exp: NOW_SEC - graceSec + 1 }), "sessions.delete"), deps)).resolves.toEqual({ ok: true, principal: HUMAN, sessionRevokedAt: null });
    await expect(authenticate(req("user", cognitoToken({ exp: NOW_SEC - graceSec - 1 }), "sessions.delete"), deps)).resolves.toEqual(UNAUTHORIZED);
    await expect(authenticate(req("user", cognitoToken({ exp: NOW_SEC - graceSec }), "sessions.delete"), deps)).resolves.toEqual(UNAUTHORIZED);
    for (const operation of ["users.get", "sessions.create", "logins.delete"]) {
      await expect(authenticate(req("user", cognitoToken({ exp: NOW_SEC - 1 }), operation), deps)).resolves.toEqual(UNAUTHORIZED);
    }
    // 猶予の内でも、取り消しの行があれば revoked_at を持ち、対応の行が無ければ session_ended
    const revokedAt = iso(NOW - 10_000);
    const revoked = setup({ revoked: { "cognito-sub-1#session-cognito-sub-1": revokedAt } }).deps;
    await expect(authenticate(req("user", cognitoToken({ exp: NOW_SEC - 60 }), "sessions.delete"), revoked)).resolves.toEqual({ ok: true, principal: HUMAN, sessionRevokedAt: revokedAt });
    await expect(authenticate(req("user", cognitoToken({ sub: "cognito-sub-new", exp: NOW_SEC - 60 }), "sessions.delete"), deps)).resolves.toEqual(SESSION_ENDED);
  });

  it("session_ended の内訳はログにだけ出し、token と JWT の項目を出さない", async () => {
    const { deps, lines } = setup();
    const token = cognitoToken({ sub: "cognito-sub-new" });
    await authenticate(req("user", token, "users.get"), deps);
    expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({ level: "info", result: "session_ended", fault: "unbound" });
    expect(lines.join("\n")).not.toContain(token);
    expect(lines.join("\n")).not.toContain("google_cognito-sub-new");
  });

  it("sessions.create の冪等の鍵は Cognito の sub と要求の token の auth_time の組で、対応の行を作る前と後で同じ", () => {
    const login = { cognitoSub: "cognito-sub-new", username: "google_cognito-sub-new", sessionId: "s-1", idp: "google", subject: "g-1", authTime: NOW_SEC, accountLabel: null, emailVerified: false } as const;
    const before = idempotencyPrincipalKey({ kind: "newcomer", login }, "sessions.create");
    expect(before).toBe(`COGNITO#cognito-sub-new#${NOW_SEC}`);
    const human = { kind: "human", userId: USER, cognitoSub: "cognito-sub-new", sessionId: "s-1", boundAuthTime: iso(NOW), authTime: NOW_SEC } as const;
    expect(idempotencyPrincipalKey(human, "sessions.create")).toBe(before);
    // サインインし直した要求（同じ sub でも auth_time が違う）は前の結果を引かない。human の boundAuthTime は使わない
    expect(idempotencyPrincipalKey({ ...human, authTime: NOW_SEC + 60 }, "sessions.create")).toBe(`COGNITO#cognito-sub-new#${NOW_SEC + 60}`);
    expect(idempotencyPrincipalKey({ ...human, boundAuthTime: iso(NOW - 60_000) }, "sessions.create")).toBe(before);
    expect(idempotencyPrincipalKey({ kind: "newcomer", login: { ...login, authTime: NOW_SEC + 60 } }, "sessions.create")).not.toBe(before);
    expect(idempotencyPrincipalKey(human, "users.get")).toBe(USER);
  });

  it("logins.create の冪等の鍵は利用者に要求のセッションと結んだ時のサインインの時刻を足す", () => {
    const human = { kind: "human", userId: USER, cognitoSub: "cognito-sub-1", sessionId: "s-1", boundAuthTime: iso(NOW - 60_000), authTime: NOW_SEC } as const;
    const key = idempotencyPrincipalKey(human, "logins.create");
    expect(key).toBe(`${USER}#LINK#cognito-sub-1#s-1#${iso(NOW - 60_000)}`);
    expect(idempotencyPrincipalKey({ ...human, sessionId: "s-2" }, "logins.create")).not.toBe(key);
    expect(idempotencyPrincipalKey({ ...human, boundAuthTime: iso(NOW) }, "logins.create")).not.toBe(key);
    // 要求の token の auth_time は使わない
    expect(idempotencyPrincipalKey({ ...human, authTime: NOW_SEC + 60 }, "logins.create")).toBe(key);
  });

  it("主体の種類ごとの冪等の鍵は決まりの値で互いに重ならず、sessions.create の外のまだ結んでいない人は投げる", () => {
    const keys = [
      idempotencyPrincipalKey({ kind: "human", userId: USER, cognitoSub: "c", sessionId: "s", boundAuthTime: iso(NOW), authTime: NOW_SEC }, "users.update"),
      idempotencyPrincipalKey({ kind: "delegation", userId: id("usr", 7), delegationId: DELEGATION, scope: { projectIds: [PROJECT], operations: "run" }, clientName: "acme-agent" }, "reports.create"),
      idempotencyPrincipalKey({ kind: "machine", userId: USER, machineId: MACHINE }, "machines.heartbeat"),
      idempotencyPrincipalKey({ kind: "mission", userId: USER, sessionId: SESSION }, "teams.create"),
      idempotencyPrincipalKey({ kind: "db_prep", projectId: PROJECT, prepId: PREP }, "db_prep.record"),
      idempotencyPrincipalKey({ kind: "github" }, "github.webhooks.create"),
      idempotencyPrincipalKey({ kind: "patrol" }, "patrol.run"),
    ];
    expect(keys).toEqual([USER, id("usr", 7), `MACHINE#${USER}#${MACHINE}`, `MISSION#${USER}#${SESSION}`, `DBPREP#${PROJECT}#${PREP}`, "GITHUB", "PATROL"]);
    expect(new Set(keys).size).toBe(keys.length);
    const login = { cognitoSub: "c", username: "google_c", sessionId: "s", idp: "google", subject: "g", authTime: NOW_SEC, accountLabel: null, emailVerified: false } as const;
    expect(() => idempotencyPrincipalKey({ kind: "newcomer", login }, "users.get")).toThrow();
  });

  it("期限と nbf は実時刻でなく注入した時計だけで照らす", async () => {
    const { deps } = setup();
    try {
      // 実時刻が期限より後でも、注入した時計で期限の前なら通る
      vi.setSystemTime(NOW + 86_400_000);
      await expect(authenticate(req("user", cognitoToken({ exp: NOW_SEC + 600, nbf: NOW_SEC - 60 })), deps)).resolves.toMatchObject({ ok: true });
      // 実時刻が nbf より前でも、注入した時計で nbf を過ぎていれば通る
      vi.setSystemTime(NOW - 86_400_000);
      await expect(authenticate(req("user", cognitoToken({ exp: NOW_SEC + 600, nbf: NOW_SEC - 60 })), deps)).resolves.toMatchObject({ ok: true });
      // 実時刻では有効でも、注入した時計で期限切れか nbf の前なら断る
      vi.setSystemTime(NOW + 86_400_000);
      await expect(authenticate(req("user", cognitoToken({ exp: NOW_SEC - 1 })), deps)).resolves.toEqual(UNAUTHORIZED);
      vi.setSystemTime(NOW - 86_400_000);
      await expect(authenticate(req("user", cognitoToken({ nbf: NOW_SEC + 60 })), deps)).resolves.toEqual(UNAUTHORIZED);
    } finally {
      vi.setSystemTime(NOW);
    }
  });

  it("期限の 1 秒前は通り、期限は注入した時計で照らす", async () => {
    const { deps } = setup();
    await expect(authenticate(req("user", cognitoToken({ exp: NOW_SEC + 1 })), deps)).resolves.toMatchObject({ ok: true });
    // 実時刻では期限の前でも、注入した時計で期限を過ぎていれば断る
    const later = { ...deps, clock: createClock(() => NOW + 2000) };
    await expect(authenticate(req("user", cognitoToken({ exp: NOW_SEC + 1 })), later)).resolves.toEqual(UNAUTHORIZED);
  });

  it("全体の形の発行元も通り、設定に無い発行元は鍵を取らずに unauthorized", async () => {
    const fetcher = fakeFetcher();
    const { deps } = setup({}, { fetcher });
    await expect(authenticate(req("user", cognitoToken({ iss: "https://cognito-idp.us-west-2.amazonaws.com/us-west-2_OTHER" })), deps)).resolves.toEqual(UNAUTHORIZED);
    expect(fetcher.calls).toHaveLength(0);
    await expect(authenticate(req("user", cognitoToken({ iss: `https://issuer-cognito-idp.us-west-2.amazonaws.com/${POOL}` })), deps)).resolves.toMatchObject({ ok: true });
  });

  it("公開鍵を取れないときは unavailable で、unauthorized にしない", async () => {
    const { deps, lines } = setup({}, { fetcher: fakeFetcher("fail") });
    await expect(authenticate(req("user", cognitoToken()), deps)).resolves.toEqual(UNAVAILABLE);
    expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({ level: "warn", result: "unavailable" });
  });

  it("受け口 mcp の JWT は鍵を取らずに unauthorized", async () => {
    const fetcher = fakeFetcher();
    const { deps } = setup({}, { fetcher });
    await expect(authenticate(req("mcp", cognitoToken()), deps)).resolves.toEqual(UNAUTHORIZED);
    expect(fetcher.calls).toHaveLength(0);
  });

  it("受け口 mcp の登録の token は行を読まずに unauthorized", async () => {
    const f = machineFixture();
    const { deps } = setup({ machine: f.record });
    const spy = vi.spyOn(deps.readers, "machine");
    await expect(authenticate(req("mcp", f.token), deps)).resolves.toEqual(UNAUTHORIZED);
    expect(spy).not.toHaveBeenCalled();
  });

  it("Cognito の設定の無い環境は人の token を断つ", async () => {
    const { deps } = setup();
    await expect(authenticate(req("user", cognitoToken()), { ...deps, cognito: null })).resolves.toEqual(UNAUTHORIZED);
  });
});

describe("authenticate: 委任", () => {
  it("受け口 user と mcp で、行の範囲とクライアントの名前を持つ委任に決まる", async () => {
    const { token, record } = delegationFixture();
    const { deps } = setup({ delegation: record });
    const principal = { kind: "delegation", userId: USER, delegationId: DELEGATION, scope: record.scope, clientName: "acme-agent" };
    await expect(authenticate(req("user", token), deps)).resolves.toEqual({ ok: true, principal, sessionRevokedAt: null });
    await expect(authenticate(req("mcp", token), deps)).resolves.toEqual({ ok: true, principal, sessionRevokedAt: null });
  });

  it("期限の 1 秒前は通り、1 秒後は unauthorized", async () => {
    const before = delegationFixture({ expiresAt: iso(NOW + 1000) });
    const after = delegationFixture({ expiresAt: iso(NOW - 1000) });
    await expect(authenticate(req("user", before.token), setup({ delegation: before.record }).deps)).resolves.toMatchObject({ ok: true });
    await expect(authenticate(req("user", after.token), setup({ delegation: after.record }).deps)).resolves.toEqual(UNAUTHORIZED);
  });

  it("秘密の違い・取り消し・無い行・形の違い・受け口の違いはどれも同じ unauthorized", async () => {
    const good = delegationFixture();
    const cases: [InboundRequest, World][] = [
      [req("user", `ndfd_${USER}.${DELEGATION}.${newSecret()}`), { delegation: good.record }],
      [req("user", good.token), { delegation: { ...good.record, revokedAt: iso(NOW - 1) } }],
      [req("user", good.token), { delegation: null }],
      [req("user", `ndfd_${USER}.${DELEGATION}.short`), { delegation: good.record }],
      [req("user", null), { delegation: good.record }],
      [req("machine", good.token), { delegation: good.record }],
    ];
    for (const [request, world] of cases) {
      await expect(authenticate(request, setup(world).deps)).resolves.toEqual(UNAUTHORIZED);
    }
  });

  it("範囲に自分の手元のマシンを選んだ印（空のプロジェクトの並び）は、主体の範囲へそのまま写る", async () => {
    const f = delegationFixture({ scope: { projectIds: [], operations: "read", localMachines: true } });
    const { deps } = setup({ delegation: f.record });
    await expect(authenticate(req("user", f.token), deps)).resolves.toMatchObject({
      ok: true,
      principal: { kind: "delegation", scope: { projectIds: [], operations: "read", localMachines: true } },
    });
  });

  it("委任の認証に成功すると、使った時刻の行を委任の行と並べて強い整合で読み、無ければ委任の行の照らしと同じトランザクションで作り、委任の行は書かない", async () => {
    const f = delegationFixture();
    const { deps, table } = setup({ delegation: f.record });
    await expect(authenticate(req("user", f.token), deps)).resolves.toMatchObject({ ok: true, principal: { kind: "delegation" } });
    expect(table.reads).toContainEqual({ table: "users", key: USED_KEY, consistent: true });
    expect(table.transactions).toHaveLength(1);
    const [check, put] = table.transactions[0] ?? [];
    expect(check).toMatchObject({
      table: "users",
      op: "check",
      key: DELEGATION_KEY,
      condition: {
        kind: "and",
        of: [
          { kind: "exists", path: "pk" },
          { kind: "cmp", path: "version", op: "=", value: 1 },
          { kind: "cmp", path: "incarnation", op: "=", value: DELEGATION_INCARNATION },
        ],
      },
    });
    expect(put).toMatchObject({ table: "users", op: "put", key: USED_KEY, condition: { kind: "not_exists", path: "pk" } });
    const used = table.row("users", USED_KEY);
    expect(used).toMatchObject({ schema_version: 1, version: 1, delegation_id: DELEGATION, user_id: USER, last_used_at: iso(NOW) });
    expect(String(used?.["incarnation"])).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(used?.["incarnation"]).not.toBe("00000000-0000-4000-8000-000000000000");
    expect(table.row("users", DELEGATION_KEY)).toEqual(delegationRowOf(1));
  });

  it("使った時刻の行は、作るときも置き換えるときも、委任の行の期限を写す", async () => {
    const expireAt = Math.floor(NOW / 1000) + 97 * 86_400;
    for (const usedAt of [undefined, iso(NOW - DELEGATION_TOUCH_MS)]) {
      const f = delegationFixture({ expireAt });
      const { deps, table } = setup({ delegation: f.record, ...(usedAt === undefined ? {} : { usedAt }) });
      await expect(authenticate(req("user", f.token), deps)).resolves.toMatchObject({ ok: true });
      expect(table.row("users", USED_KEY)).toMatchObject({ last_used_at: iso(NOW), expire_at: expireAt });
    }
  });

  it("使った時刻の行は last_used_at が DELEGATION_TOUCH_MS より前のときだけ、読んだ行の version と incarnation を条件に置き換え、委任の行の version は変わらない", async () => {
    const recent = delegationFixture();
    const a = setup({ delegation: recent.record, usedAt: iso(NOW - DELEGATION_TOUCH_MS + 1) });
    await expect(authenticate(req("user", recent.token), a.deps)).resolves.toMatchObject({ ok: true });
    expect(a.table.transactions).toHaveLength(0);
    expect(a.table.row("users", USED_KEY)).toEqual(usedRowOf(iso(NOW - DELEGATION_TOUCH_MS + 1)));

    const old = delegationFixture();
    const b = setup({ delegation: old.record, usedAt: iso(NOW - DELEGATION_TOUCH_MS) });
    await expect(authenticate(req("user", old.token), b.deps)).resolves.toMatchObject({ ok: true });
    expect(b.table.transactions).toHaveLength(1);
    expect(b.table.transactions[0]?.[1]).toMatchObject({
      op: "put",
      key: USED_KEY,
      condition: {
        kind: "and",
        of: [
          { kind: "exists", path: "pk" },
          { kind: "cmp", path: "version", op: "=", value: 1 },
          { kind: "cmp", path: "incarnation", op: "=", value: USED_INCARNATION },
        ],
      },
    });
    expect(b.table.row("users", USED_KEY)).toEqual({ ...usedRowOf(iso(NOW)), version: 2 });
    expect(b.table.row("users", DELEGATION_KEY)).toEqual(delegationRowOf(1));
  });

  it("秘密の部分が違う・期限を過ぎた・取り消した委任の token の要求では、時刻の行を作らず書き換えない（行が無い場合も古い場合も）", async () => {
    const good = delegationFixture();
    const cases: [string, DelegationRecord][] = [
      [`ndfd_${USER}.${DELEGATION}.${newSecret()}`, good.record],
      [good.token, { ...good.record, expiresAt: iso(NOW - 1000) }],
      [good.token, { ...good.record, revokedAt: iso(NOW - 1) }],
    ];
    for (const [token, record] of cases) {
      for (const usedAt of [undefined, iso(NOW - DELEGATION_TOUCH_MS)]) {
        const { deps, table } = setup({ delegation: record, ...(usedAt === undefined ? {} : { usedAt }) });
        await expect(authenticate(req("user", token), deps)).resolves.toEqual(UNAUTHORIZED);
        expect(table.transactions).toHaveLength(0);
        expect(table.row("users", USED_KEY)).toEqual(usedAt === undefined ? undefined : usedRowOf(usedAt));
      }
    }
  });

  it("委任した人が今の席を 1 つも持たなければ、主体は決めたまま時刻の行を作らず書き換えない（行が無い場合も古い場合も）", async () => {
    for (const usedAt of [undefined, iso(NOW - DELEGATION_TOUCH_MS)]) {
      const f = delegationFixture();
      const { deps, table } = setup({ delegation: f.record, seats: 0, ...(usedAt === undefined ? {} : { usedAt }) });
      await expect(authenticate(req("user", f.token), deps)).resolves.toMatchObject({ ok: true, principal: { kind: "delegation" } });
      expect(table.transactions).toHaveLength(0);
      expect(table.row("users", USED_KEY)).toEqual(usedAt === undefined ? undefined : usedRowOf(usedAt));
    }
  });

  it("認証の読みの後に delegations.revoke が確定して委任の行の版が進むと、時刻の行を作らず置き換えず、主体は決めたまま warn を残す", async () => {
    for (const usedAt of [undefined, iso(NOW - DELEGATION_TOUCH_MS)]) {
      const f = delegationFixture();
      const { deps, table, lines } = setup({ delegation: f.record, delegationRowVersion: 2, ...(usedAt === undefined ? {} : { usedAt }) });
      await expect(authenticate(req("user", f.token), deps)).resolves.toMatchObject({ ok: true, principal: { kind: "delegation" } });
      expect(table.transactions).toHaveLength(1);
      expect(table.row("users", USED_KEY)).toEqual(usedAt === undefined ? undefined : usedRowOf(usedAt));
      expect(table.row("users", DELEGATION_KEY)).toEqual(delegationRowOf(2));
      expect(lines.map((l) => JSON.parse(l))).toContainEqual(expect.objectContaining({ level: "warn", principal: "delegation", result: "conflict" }));
    }
  });

  // 委任の行の照らし（authenticate.ts の delegationUnchanged と storedCondition）の今の振る舞い。
  // 条件は attribute_exists(pk) と、version・incarnation のそれぞれを「保存の値があれば =、無ければ attribute_not_exists」にした and。onConflict は fail
  it.each([
    ["両方に値", { version: { kind: "value", value: 1 }, incarnation: { kind: "value", value: DELEGATION_INCARNATION } }, [{ kind: "cmp", path: "version", op: "=", value: 1 }, { kind: "cmp", path: "incarnation", op: "=", value: DELEGATION_INCARNATION }]],
    ["incarnation が無い", { version: { kind: "value", value: 1 }, incarnation: { kind: "absent" } }, [{ kind: "cmp", path: "version", op: "=", value: 1 }, { kind: "not_exists", path: "incarnation" }]],
    ["version が無い", { version: { kind: "absent" }, incarnation: { kind: "value", value: DELEGATION_INCARNATION } }, [{ kind: "not_exists", path: "version" }, { kind: "cmp", path: "incarnation", op: "=", value: DELEGATION_INCARNATION }]],
    ["両方とも無い", { version: { kind: "absent" }, incarnation: { kind: "absent" } }, [{ kind: "not_exists", path: "version" }, { kind: "not_exists", path: "incarnation" }]],
    ["形の違う保存の値（文字列の version）もそのまま", { version: { kind: "value", value: "1" }, incarnation: { kind: "value", value: DELEGATION_INCARNATION } }, [{ kind: "cmp", path: "version", op: "=", value: "1" }, { kind: "cmp", path: "incarnation", op: "=", value: DELEGATION_INCARNATION }]],
  ] as const)("委任の行の照らしは、読んだ委任の行に保存してあった値で組む: %s", async (_name, stored, columns) => {
    const f = delegationFixture({ stored: stored as DelegationRecord["stored"] });
    const { deps, table } = setup({ delegation: f.record });
    await expect(authenticate(req("user", f.token), deps)).resolves.toMatchObject({ ok: true, principal: { kind: "delegation" } });
    expect(table.transactions).toHaveLength(1);
    expect(table.transactions[0]?.[0]).toEqual({
      table: "users",
      op: "check",
      key: DELEGATION_KEY,
      condition: { kind: "and", of: [{ kind: "exists", path: "pk" }, ...columns] },
      onConflict: "fail",
    });
  });

  it("委任の行の照らしは表の上で、保存してあった値のままなら通り、incarnation が変わったか行が消えていれば外れて時刻の行を作らない", async () => {
    const { incarnation: _i, ...withoutIncarnation } = delegationRowOf(1);
    const cases: [DelegationRecord["stored"], Record<string, unknown> | null, boolean][] = [
      // incarnation を持たない旧形式の行を、無いこととして照らす
      [{ version: { kind: "value", value: 1 }, incarnation: { kind: "absent" } }, withoutIncarnation, true],
      // 保存の値は incarnation が無いのに、表の行には incarnation がある（作り直された）
      [{ version: { kind: "value", value: 1 }, incarnation: { kind: "absent" } }, delegationRowOf(1), false],
      [{ version: { kind: "value", value: 1 }, incarnation: { kind: "value", value: DELEGATION_INCARNATION } }, { ...delegationRowOf(1), incarnation: USED_INCARNATION }, false],
      [{ version: { kind: "value", value: 1 }, incarnation: { kind: "value", value: DELEGATION_INCARNATION } }, null, false],
    ];
    for (const [stored, row, passes] of cases) {
      const f = delegationFixture({ stored });
      const { deps, table, lines } = setup({ delegation: f.record });
      if (row === null) table.remove("users", DELEGATION_KEY);
      else table.seed("users", row);
      await expect(authenticate(req("user", f.token), deps)).resolves.toMatchObject({ ok: true, principal: { kind: "delegation" } });
      expect(table.transactions).toHaveLength(1);
      expect(table.row("users", USED_KEY) !== undefined).toBe(passes);
      if (!passes) expect(lines.map((l) => JSON.parse(l))).toContainEqual(expect.objectContaining({ level: "warn", principal: "delegation", result: "conflict" }));
    }
  });

  it("最後に使った時刻を書けなくても主体は決まり、warn を残し、行の値と委任の ID を出さない", async () => {
    const f = delegationFixture();
    const { deps, lines, table } = setup({ delegation: f.record });
    table.failNext("unavailable");
    await expect(authenticate(req("user", f.token), deps)).resolves.toMatchObject({ ok: true, principal: { kind: "delegation" } });
    expect(lines.map((l) => JSON.parse(l))).toContainEqual(expect.objectContaining({ level: "warn", principal: "delegation", error: "WriteUnavailableError" }));
    const text = lines.join("\n");
    expect(text).not.toContain(DELEGATION);
    expect(text).not.toContain(f.secret);
    expect(text).not.toContain("last_used_at");
  });

  it("表に届かないときは unavailable", async () => {
    const f = delegationFixture();
    const failure = Object.assign(new Error("down"), { name: "InternalServerError" });
    await expect(authenticate(req("user", f.token), setup({ delegation: f.record, fail: failure }).deps)).resolves.toEqual(UNAVAILABLE);
    // 委任の使った時刻の行の読みが表に届かないときも同じ
    const unread = setup({ delegation: f.record });
    unread.table.failReads(failure);
    await expect(authenticate(req("user", f.token), unread.deps)).resolves.toEqual(UNAVAILABLE);
  });

  it("ログに token・秘密の部分・要約値を出さず、unauthorized の内訳はログにだけ出す", async () => {
    const f = delegationFixture();
    const { deps, lines } = setup({ delegation: { ...f.record, revokedAt: iso(NOW - 1) } });
    const result = await authenticate(req("user", f.token), deps);
    expect(result).toEqual(UNAUTHORIZED);
    const text = lines.join("\n");
    expect(text).not.toContain(f.secret);
    expect(text).not.toContain(f.record.secretSha256);
    expect(text).not.toContain(DELEGATION);
    expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({ level: "info", result: "unauthorized", fault: "revoked" });
  });
});

describe("authenticate: 手元のマシン", () => {
  it("登録の token で手元のマシンに決まる", async () => {
    const f = machineFixture();
    await expect(authenticate(req("machine", f.token, "machine.runs.pull"), setup({ machine: f.record }).deps)).resolves.toEqual({
      ok: true,
      principal: { kind: "machine", userId: USER, machineId: MACHINE },
      sessionRevokedAt: null,
    });
  });

  it("取り消し・期限切れ・秘密の違い・受け口の違いは unauthorized", async () => {
    const f = machineFixture();
    const cases: [InboundRequest, MachineRecord][] = [
      [req("machine", f.token), { ...f.record, revokedAt: iso(NOW - 1) }],
      [req("machine", f.token), { ...f.record, expiresAt: iso(NOW) }],
      [req("machine", `ndfm_${USER}.${MACHINE}.${newSecret()}`), f.record],
      [req("user", f.token), f.record],
      [req("mcp", f.token), f.record],
      [req("machine", signedToken({ aud: "acme", exp: NOW_SEC + 3600 })), f.record],
      [req("machine", cognitoToken()), f.record],
    ];
    for (const [request, record] of cases) {
      await expect(authenticate(request, setup({ machine: record }).deps)).resolves.toEqual(UNAUTHORIZED);
    }
  });
});

describe("authenticate: ミッションの証明", () => {
  function missionFixture(over: Partial<MissionRecord> = {}) {
    const secret = newSecret();
    return { token: `ndfs_${USER}.${SESSION}.${secret}`, record: { secretSha256: sha256(secret), expiresAt: iso(NOW + 3_600_000), revokedAt: null, ...over } };
  }

  it("行と合えば、利用者向けの操作と MCP で、利用者とセッションの ID を持つ主体に決まる", async () => {
    const f = missionFixture();
    for (const endpoint of ["user", "mcp"] as const) {
      await expect(authenticate(req(endpoint, f.token), setup({ mission: f.record }).deps)).resolves.toEqual({ ok: true, principal: { kind: "mission", userId: USER, sessionId: SESSION }, sessionRevokedAt: null });
    }
  });

  it("行が無い・取り消し・期限切れ・秘密の違い・形の違い・マシンの経路は unauthorized", async () => {
    const f = missionFixture();
    const cases: [InboundRequest, MissionRecord | null][] = [
      [req("user", f.token), null],
      [req("user", f.token), { ...f.record, revokedAt: iso(NOW - 1) }],
      [req("user", f.token), { ...f.record, expiresAt: iso(NOW) }],
      [req("user", missionFixture().token), f.record],
      [req("user", `ndfs_${USER}.${MACHINE}.${newSecret()}`), f.record],
      [req("machine", f.token), f.record],
    ];
    for (const [request, record] of cases) {
      await expect(authenticate(request, setup({ mission: record }).deps)).resolves.toEqual(UNAUTHORIZED);
    }
  });

  it("差し替えの間は、今の証明も 1 つ前の証明も通り、期限はそれぞれの行で照らす", async () => {
    const [now, earlier] = [missionFixture(), missionFixture({ expiresAt: iso(NOW) })];
    const mission = [now.record, earlier.record];
    expect((await authenticate(req("user", now.token), setup({ mission }).deps)).ok).toBe(true);
    await expect(authenticate(req("user", earlier.token), setup({ mission }).deps)).resolves.toEqual(UNAUTHORIZED);
    const kept = { ...earlier.record, expiresAt: iso(NOW + 1) };
    expect((await authenticate(req("user", earlier.token), setup({ mission: [now.record, kept] }).deps)).ok).toBe(true);
  });
});

describe("authenticate: 手元の Chrome のつないだタブの印", () => {
  const marked = (agentConnection: string, token = cognitoToken(), operation?: string): InboundRequest => ({ ...req("user", token, operation), agentConnection });

  it("本人の要求は、つないだセッションのミッションの証明と同じ主体になる。引けない値でも、空でも、本人には決まらない", async () => {
    const { deps } = setup();
    const mission = (sessionId: string | null) => ({ ok: true, principal: { kind: "mission", userId: USER, sessionId, isTab: true }, sessionRevokedAt: null });
    await expect(authenticate(marked(CONNECTION), deps)).resolves.toEqual(mission(SESSION));
    for (const value of ["bcn_unknown", ""]) await expect(authenticate(marked(value), deps)).resolves.toEqual(mission(null));
  });

  it("開発者モードが今も効く接続の印なら、本人の主体のまま AI の操作の印が付き、印の無い要求には接続中の印が付く", async () => {
    const { deps } = setup();
    const developer = { connectionId: CONNECTION as Id<"bcn">, sessionId: SESSION };
    const withReader: AuthDeps = { ...deps, readers: { ...deps.readers, developerConnection: async (_principal, value) => (value === null || value === CONNECTION ? developer : null) } };
    await expect(authenticate(marked(CONNECTION), withReader)).resolves.toMatchObject({ principal: { kind: "human", userId: USER, developer: { kind: "agent", ...developer } } });
    await expect(authenticate(req("user", cognitoToken()), withReader)).resolves.toMatchObject({ principal: { kind: "human", userId: USER, developer: { kind: "connected" } } });
    await expect(authenticate(marked("bcn_unknown"), withReader)).resolves.toMatchObject({ principal: { kind: "mission", isTab: true } });
  });

  it("開発者モードの接続の AI の冪等の鍵は、本人の鍵と重ならず、接続中の印は鍵を変えない", () => {
    const human: Principal = { kind: "human", userId: USER, cognitoSub: "c", sessionId: "s", boundAuthTime: iso(NOW), authTime: NOW_SEC };
    const agent: Principal = { ...human, developer: { kind: "agent", connectionId: CONNECTION as Id<"bcn">, sessionId: SESSION } };
    for (const operation of ["approvals.answer", "logins.create"]) {
      const own = idempotencyPrincipalKey(human, operation);
      expect(idempotencyPrincipalKey(agent, operation)).not.toBe(own);
      expect(idempotencyPrincipalKey({ ...human, developer: { kind: "connected" } }, operation)).toBe(own);
    }
  });

  it("まだ結んでいない人の要求は、AI の操作の印を持つ", async () => {
    await expect(authenticate(marked(CONNECTION, cognitoToken({ sub: "cognito-sub-new" }), "sessions.create"), setup().deps)).resolves.toMatchObject({ ok: true, principal: { kind: "newcomer", isAgent: true } });
  });

  it("token が正しくなければ、印があっても unauthorized", async () => {
    await expect(authenticate(marked(CONNECTION, cognitoToken({ exp: NOW_SEC - 1 })), setup().deps)).resolves.toEqual(UNAUTHORIZED);
  });
});

describe("authenticate: GitHub", () => {
  const body = Buffer.from('{"action":"opened"}');
  const signature = `sha256=${createHmac("sha256", "acme-webhook-secret").update(body).digest("hex")}`;

  it("本文の HMAC-SHA256 が合えば GitHub に決まり、Authorization を読まない", async () => {
    const request: InboundRequest = { endpoint: "github", operation: "", token: null, rawBody: body, signature };
    await expect(authenticate(request, setup().deps)).resolves.toEqual({ ok: true, principal: { kind: "github" }, sessionRevokedAt: null });
  });

  it("UTF-8 として正しくない本文もバイト列のまま照らす", async () => {
    const raw = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
    const sig = `sha256=${createHmac("sha256", "acme-webhook-secret").update(raw).digest("hex")}`;
    await expect(authenticate({ endpoint: "github", operation: "", token: null, rawBody: raw, signature: sig }, setup().deps)).resolves.toEqual({ ok: true, principal: { kind: "github" }, sessionRevokedAt: null });
  });

  it("署名が違う・無い・秘密が無いと unauthorized", async () => {
    const base: InboundRequest = { endpoint: "github", operation: "", token: null, rawBody: body, signature };
    await expect(authenticate({ ...base, rawBody: Buffer.concat([body, Buffer.from(" ")]) }, setup().deps)).resolves.toEqual(UNAUTHORIZED);
    await expect(authenticate({ ...base, signature: null }, setup().deps)).resolves.toEqual(UNAUTHORIZED);
    await expect(authenticate(base, setup({}, { webhookSecret: null }).deps)).resolves.toEqual(UNAUTHORIZED);
  });
});

describe("authenticate: 読み手の失敗", () => {
  it("どの主体でも読み手が投げれば unavailable で、ログは warn", async () => {
    const failure = Object.assign(new Error("down"), { name: "InternalServerError" });
    const f = machineFixture();
    const { deps, lines } = setup({ fail: failure });
    const spy = vi.spyOn(deps.readers, "machine");
    await expect(authenticate(req("machine", f.token), deps)).resolves.toEqual(UNAVAILABLE);
    expect(spy).toHaveBeenCalledOnce();
    expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({ level: "warn", error: "InternalServerError" });
  });

  it("人の対応の行か取り消しの行を読めなければ unavailable", async () => {
    const failure = Object.assign(new Error("down"), { name: "InternalServerError" });
    await expect(authenticate(req("user", cognitoToken()), setup({ fail: failure }).deps)).resolves.toEqual(UNAVAILABLE);
    // 利用者プールに届かないときも unavailable
    const { deps } = setup();
    vi.spyOn(deps.readers, "cognitoIdentity").mockRejectedValue(failure);
    await expect(authenticate(req("user", cognitoToken({ sub: "cognito-sub-new" }), "sessions.create"), deps)).resolves.toEqual(UNAVAILABLE);
  });
});
