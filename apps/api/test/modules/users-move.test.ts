import { authenticate, type AuthDeps, type CognitoAdmin, type CognitoAdminUser, type CognitoLogin, type Principal } from "@nd-factory/core/auth";
import type { LinkVerdict } from "@nd-factory/core/auth/verify-login-link";
import { createClock } from "@nd-factory/core/clock";
import { writeAtomically, type TransactItem } from "@nd-factory/core/conditional-write";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import type { UserModuleDeps } from "../../src/modules/users/index.ts";
import { loginLinksCreateHandler, loginsCreateHandler } from "../../src/modules/users/link.ts";
import { createAuthReaders } from "../../src/modules/users/readers.ts";
import { sessionsCreateHandler } from "../../src/modules/users/sessions.ts";

// ログインの移し（#720）。Google の利用者の設定から、別の空の利用者に結ばれた GitHub のログインを認証し直して移す流れを、
// ハンドラーと偽の表で通す。DynamoDB と Cognito には触れない

const NOW = Date.parse("2026-12-15T03:04:05.000Z");
const clock = createClock(() => NOW);
const IDPS = { google: "Google", github: "github" } as const;
const KEY = ["6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a51", "6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a52", "6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a53", "6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a54"] as const;

const GOOGLE: CognitoLogin = {
  cognitoSub: "acme-sub-google",
  username: "google_acme-sub-google",
  sessionId: "acme-jti-google",
  idp: "google",
  subject: "acme-google-1",
  authTime: NOW / 1000 - 600,
  accountLabel: "ops@example.com",
  emailVerified: true,
};
// うっかり GitHub でサインインして、空の利用者ができたときのログイン
const GITHUB: CognitoLogin = {
  cognitoSub: "acme-sub-github",
  username: "github_acme-sub-github",
  sessionId: "acme-jti-github",
  idp: "github",
  subject: "acme-github-1",
  authTime: NOW / 1000 - 300,
  accountLabel: "ops@example.com",
  emailVerified: true,
};
// 移すために、Google の利用者の設定から GitHub で認証し直したログイン
const RELINK: CognitoLogin = { ...GITHUB, sessionId: "acme-jti-relink", authTime: NOW / 1000 - 10 };

const githubUser: CognitoAdminUser = { sub: GITHUB.cognitoSub, identities: [{ providerName: "github", userId: GITHUB.subject }], email: "ops@example.com", emailVerified: true };
const cognito: CognitoAdmin = {
  getUser: async (username) => (username === GITHUB.username ? githubUser : null),
  globalSignOut: async () => {
    throw new Error("呼ばれない");
  },
  deleteUser: async () => {
    throw new Error("呼ばれない");
  },
};

const depsWith = (verdict: LinkVerdict): UserModuleDeps => ({
  cognito,
  clock,
  config: {
    appClientId: "acme-client",
    authorizeUrl: "https://login.example.com/oauth2/authorize",
    tokenUrl: "https://login.example.com/oauth2/token",
    webOrigin: "https://app.example.com",
    idpNames: IDPS,
    enabledIdps: ["google", "github"],
    loginPrompts: { google: null, github: null },
  },
  link: { exchange: async () => ({ ok: true, accessToken: "acme-access" }), verify: async () => verdict },
});

const ctxOf = (table: FakeTable, principal: Principal): HandlerContext =>
  ({ principal, authz: { decision: "allow", projectId: null, role: null }, clock, db: table.db, sessionRevokedAt: null, attemptId: "attempt" }) as unknown as HandlerContext;

const humanOf = (userId: Id<"usr">, login: CognitoLogin): Principal => ({
  kind: "human",
  userId,
  cognitoSub: login.cognitoSub,
  sessionId: login.sessionId,
  boundAuthTime: new Date(login.authTime * 1000).toISOString(),
  authTime: login.authTime,
});

const commit = (table: FakeTable, writes: readonly TransactItem[]) => writeAtomically(table.db, writes);
const itemOf = (out: HandlerOutput) => (out.result as { item?: Record<string, unknown> }).item;

// 初めてのサインインで利用者を作る
async function firstSignin(table: FakeTable, login: CognitoLogin): Promise<Id<"usr">> {
  const out = await sessionsCreateHandler(depsWith({ ok: false, reason: "link_invalid" }))({ idempotency_key: KEY[0], start_new: true }, ctxOf(table, { kind: "newcomer", login }));
  expect((await commit(table, out.writes)).ok).toBe(true);
  return itemOf(out)?.["user_id"] as Id<"usr">;
}

// Google の利用者と、GitHub でできた空の利用者がいる表
async function world() {
  const table = fakeTable();
  const google = await firstSignin(table, GOOGLE);
  const empty = await firstSignin(table, GITHUB);
  return { table, google, empty };
}

// Google の利用者が GitHub のつなぐ流れを始め、認証し直して交換する。交換の結果を返す
async function exchange(table: FakeTable, google: Id<"usr">, owner: Id<"usr">) {
  const deps = depsWith({ ok: true, login: RELINK, accountLabel: "ops@example.com", emailVerified: true, owner });
  const ctx = ctxOf(table, humanOf(google, GOOGLE));
  const started = await loginLinksCreateHandler(deps)({ idp: "github", idempotency_key: KEY[1] }, ctx);
  expect((await commit(table, started.writes)).ok).toBe(true);
  const state = itemOf(started)?.["link_id"] as string;
  const exchanged = await loginsCreateHandler(deps)({ state, code: "acme-code", idempotency_key: KEY[2] }, ctx);
  const confirm = () => loginsCreateHandler(deps)({ state, confirm: true, idempotency_key: KEY[3] }, ctx);
  return { exchanged, confirm };
}

const partition = (table: FakeTable, userId: string) => table.rows("users").filter((r) => r["pk"] === `USER#${userId}`);
const bindingOf = (table: FakeTable) => table.row("users", { pk: `COGNITO#${GITHUB.cognitoSub}`, sk: "COGNITO" });

describe("ログインの移し（#720）", () => {
  it("空の利用者に結ばれた GitHub のログインを、Google の利用者の設定から認証し直して移せる。空の利用者の行（USER・LOGIN）は消え、一意の行と対応の行は Google の利用者を指す", async () => {
    const { table, google, empty } = await world();
    const { exchanged, confirm } = await exchange(table, google, empty);
    // 交換は、移せること（残っているものが無い）を返し、まだ結ばない
    expect(exchanged.result).toEqual({ ok: true, item: { idp: "github", account_label: "ops@example.com", linked: false, move: { remaining: [] } } });
    expect((await commit(table, exchanged.writes)).ok).toBe(true);
    expect(bindingOf(table)).toMatchObject({ user_id: empty });

    const confirmed = await confirm();
    expect(confirmed.result).toEqual({ ok: true, item: { idp: "github", account_label: "ops@example.com", linked: true } });
    expect((await commit(table, confirmed.writes)).ok).toBe(true);

    expect(partition(table, empty)).toEqual([]);
    expect(table.row("users", { pk: "LOGIN#github#acme-github-1", sk: "LOGIN" })).toMatchObject({ user_id: google, cognito_sub: GITHUB.cognitoSub });
    expect(bindingOf(table)).toMatchObject({ user_id: google, cognito_username: GITHUB.username });
    expect(table.rows("users").filter((r) => r["user_id"] === empty)).toEqual([]);
    expect(table.row("users", { pk: `USER#${google}`, sk: "USER" })).toMatchObject({ login_count: 2 });
    expect(table.row("users", { pk: `USER#${google}`, sk: "LOGIN#github#acme-github-1" })).toMatchObject({ cognito_sub: GITHUB.cognitoSub });
  });

  it("移した後は、GitHub でサインインすると Google の利用者に入る。移す前に GitHub で始めたセッションの token は通さない", async () => {
    const { table, google, empty } = await world();
    const { exchanged, confirm } = await exchange(table, google, empty);
    expect((await commit(table, exchanged.writes)).ok).toBe(true);
    const authDeps = (authTime: number): AuthDeps => ({
      cognito: async () => ({ ok: true, value: { sub: GITHUB.cognitoSub, username: GITHUB.username, authTime, originJti: "acme-jti-next" } }),
      webhookSecret: null,
      readers: { ...createAuthReaders(table.db, cognito, IDPS), delegation: async () => null, machine: async () => null, mission: async () => null, connectedSession: async () => null },
      db: table.db,
      seatsOf: async () => [],
      clock,
    });
    const request = { endpoint: "user", operation: "sessions.create", token: "aaa.bbb.ccc" } as const;
    // 移す前は、GitHub で始めたセッションは空の利用者に入る
    expect(await authenticate({ ...request, operation: "users.get" }, authDeps(GITHUB.authTime))).toMatchObject({ ok: true, principal: { kind: "human", userId: empty } });
    expect((await commit(table, (await confirm()).writes)).ok).toBe(true);

    const next = await authenticate(request, authDeps(NOW / 1000));
    expect(next).toMatchObject({ ok: true, principal: { kind: "human", userId: google } });
    if (!next.ok) throw new Error("通らない");
    const signin = await sessionsCreateHandler(depsWith({ ok: false, reason: "link_invalid" }))({ idempotency_key: KEY[0] }, ctxOf(table, next.principal));
    expect(signin.result).toEqual({ ok: true, item: { user_id: google } });

    expect(await authenticate({ ...request, operation: "users.get" }, authDeps(GITHUB.authTime))).toEqual({ ok: false, reason: "session_ended" });
  });

  it("期限で消えるミッションの証明の行だけが残っていても、移しを止めない", async () => {
    const { table, google, empty } = await world();
    table.seed("local", { pk: `USER#${empty}`, sk: "MISSION#ses_01890a5d-ac96-774b-bcce-000000000009" });
    const { exchanged } = await exchange(table, google, empty);
    expect(itemOf(exchanged)).toMatchObject({ move: { remaining: [] } });
  });

  it("移しの元にチームの席と PC が残っていれば、交換はそれを返し、確定は 409 login_not_movable で何も書かない", async () => {
    const { table, google, empty } = await world();
    table.setIndex("teams", "user-seats", [{ sk: `SEAT#${empty}`, user_id: empty, team_id: "team_01890a5d-ac96-774b-bcce-000000000009", role: "owner" }]);
    table.seed("local", { pk: `USER#${empty}`, sk: "MACHINE#mch_01890a5d-ac96-774b-bcce-000000000009" });
    const { exchanged, confirm } = await exchange(table, google, empty);
    expect(itemOf(exchanged)).toMatchObject({ linked: false, move: { remaining: ["teams", "machines"] } });
    expect((await commit(table, exchanged.writes)).ok).toBe(true);

    const before = table.rows("users").filter((r) => !String(r["sk"]).startsWith("LINK#"));
    const confirmed = await confirm();
    expect(confirmed.result).toEqual({ ok: false, status: 409, reason: "login_not_movable" });
    expect(confirmed.writes).toEqual([]);
    expect(table.rows("users").filter((r) => !String(r["sk"]).startsWith("LINK#"))).toEqual(before);
  });

  it("交換の後に移しの元へ委任ができたら、確定で読み直して 409 login_not_movable にする", async () => {
    const { table, google, empty } = await world();
    const { exchanged, confirm } = await exchange(table, google, empty);
    expect((await commit(table, exchanged.writes)).ok).toBe(true);
    table.seed("users", { pk: `USER#${empty}`, sk: "DELEGATION#dlg_01890a5d-ac96-774b-bcce-000000000009" });
    expect((await confirm()).result).toEqual({ ok: false, status: 409, reason: "login_not_movable" });
  });

  it("移しの元にほかのログインがあれば logins を返す（空でない）", async () => {
    const { table, google, empty } = await world();
    const user = table.row("users", { pk: `USER#${empty}`, sk: "USER" });
    table.seed("users", { ...user, login_count: 2 });
    table.seed("users", { pk: `USER#${empty}`, sk: "LOGIN#google#acme-google-2" });
    const { exchanged } = await exchange(table, google, empty);
    expect(itemOf(exchanged)).toMatchObject({ move: { remaining: ["logins"] } });
  });

  it("今の利用者に既に結んだアカウントは 409 already_linked で、流れを進めない", async () => {
    const { table, google } = await world();
    const { exchanged } = await exchange(table, google, google);
    expect(exchanged.result).toEqual({ ok: false, status: 409, reason: "already_linked" });
    expect(exchanged.writes).toEqual([]);
  });

  it("交換の後に移しの元の利用者が先に消えていたら 409 link_invalid で何も書かない", async () => {
    const { table, google, empty } = await world();
    const { exchanged, confirm } = await exchange(table, google, empty);
    expect((await commit(table, exchanged.writes)).ok).toBe(true);
    table.remove("users", { pk: `USER#${empty}`, sk: "USER" });
    const confirmed = await confirm();
    expect(confirmed.result).toEqual({ ok: false, status: 409, reason: "link_invalid" });
    expect(confirmed.writes).toEqual([]);
  });

  it("確定を読んだ後に移しの元の行が変わると、トランザクションが外れて何も移らない", async () => {
    const { table, google, empty } = await world();
    const { exchanged, confirm } = await exchange(table, google, empty);
    expect((await commit(table, exchanged.writes)).ok).toBe(true);
    const confirmed = await confirm();
    const user = table.row("users", { pk: `USER#${empty}`, sk: "USER" });
    table.seed("users", { ...user, version: Number(user?.["version"]) + 1, display_name: "acme" });
    expect((await commit(table, confirmed.writes)).ok).toBe(false);
    expect(bindingOf(table)).toMatchObject({ user_id: empty });
    expect(table.row("users", { pk: `USER#${google}`, sk: "USER" })).toMatchObject({ login_count: 1 });
  });
});
