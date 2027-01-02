import { OPERATIONS } from "@nd-factory/contracts/operations";
import type { AuthReaders, AuthSetup, CognitoAdmin, CognitoCheck, CognitoClaims } from "@nd-factory/core/auth";
import { verifyLoginToLink } from "@nd-factory/core/auth/verify-login-link";
import { createClock } from "@nd-factory/core/clock";
import { dispatch, type DispatchDeps, type DispatchResult } from "@nd-factory/core/dispatch";
import { IDEMPOTENCY_LEASE_MS, LOGIN_DELETE_LEASE_MS } from "@nd-factory/core/idempotency";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createApiHandlers, createApiScope } from "../../src/entries/api-fn.ts";
import type { UserModuleConfig, UserModuleDeps } from "../../src/modules/users/index.ts";
import { createAuthReaders } from "../../src/modules/users/readers.ts";
import { INVITATION_TTL_MS } from "../../src/modules/teams/rules.ts";

// 場面ごとの結合テスト。dispatch（認証・認可・冪等キー・要求元の照合）と、api-fn がつなぐ本物の 18 のハンドラー・利用者の認証の読み手と、
// 擬似の表・擬似の利用者プールを組み合わせ、docs/nd-factory/detail/signin.md の「ログインを外す」の手順と同じ結果になることを確かめる。
// ハンドラーごとの振る舞いは users.test.ts と teams.test.ts が持つ

const T0 = Date.parse("2026-12-10T03:04:05.000Z");
const T0_SEC = T0 / 1000;
const IDPS = { google: "Google", github: "github" } as const;
const CONFIG: UserModuleConfig = {
  appClientId: "acme-client",
  authorizeUrl: "https://login.example.com/oauth2/authorize",
  tokenUrl: "https://login.example.com/oauth2/token",
  webOrigin: "https://app.example.com",
  idpNames: IDPS,
  enabledIdps: ["google", "github"],
  loginPrompts: { google: "select_account", github: "login" },
};

// 2 つのログイン。X は Google、Y は GitHub で、どちらにも Cognito の利用者が 1 つずつある
type LoginSpec = {
  readonly idp: "google" | "github";
  readonly subject: string;
  readonly sub: string;
  readonly username: string;
  readonly email: string;
  readonly hostedDomain?: string;
  readonly authTime: number;
};
const X: LoginSpec = {
  idp: "google",
  subject: "acme-google-1",
  sub: "acme-sub-x",
  username: "google_acme-sub-x",
  email: "ops@example.com",
  authTime: T0_SEC - 60,
};
const Y: LoginSpec = {
  idp: "github",
  subject: "acme-github-1",
  sub: "acme-sub-y",
  username: "github_acme-sub-y",
  email: "dev@example.com",
  authTime: T0_SEC,
};

// 冪等キー（UUIDv7 の形）
const key = (n: number): string => `0193a1b2-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const K1 = key(0xa1);
const K2 = key(0xa2);
const K3 = key(0xa3);

const refused = (status: number, reason: string) => ({
  ok: false,
  status,
  reason,
});
const STATE_MISMATCH = refused(409, "state_mismatch");
const IN_PROGRESS_ELSEWHERE = refused(409, "login_delete_in_progress");
const LAST_LOGIN = refused(409, "last_login");

type Name = "globalSignOut" | "deleteUser";

// 擬似の利用者プール。username ごとの利用者（sub・identities・email）を持ち、管理の呼び出しを記録する。
// hold した呼び出しは release まで返さず、failOnce した呼び出しは 1 回だけ投げる
function fakePool(logins: readonly LoginSpec[]) {
  const users = new Map(logins.map((l) => [l.username, l]));
  const signedOut = new Set<string>();
  const calls: string[] = [];
  const holds = new Map<Name, { reached: () => void; release: Promise<void> }>();
  const failures = new Map<Name, Error>();

  function hold(name: Name): { reached: Promise<void>; release: () => void } {
    let reached = (): void => undefined;
    let release = (): void => undefined;
    const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
    const releasePromise = new Promise<void>((resolve) => (release = resolve));
    holds.set(name, { reached, release: releasePromise });
    return { reached: reachedPromise, release };
  }

  async function send(name: Name, username: string): Promise<void> {
    calls.push(`${name}:${username}`);
    const held = holds.get(name);
    if (held !== undefined) {
      holds.delete(name);
      held.reached();
      await held.release;
    }
    const failure = failures.get(name);
    if (failure !== undefined) {
      failures.delete(name);
      throw failure;
    }
    if (!users.has(username))
      throw Object.assign(new Error("not found"), {
        name: "UserNotFoundException",
      });
    if (name === "globalSignOut") signedOut.add(username);
    else users.delete(username);
  }

  const admin: CognitoAdmin = {
    async getUser(username) {
      calls.push(`getUser:${username}`);
      const l = users.get(username);
      if (l === undefined) return null;
      return {
        sub: l.sub,
        identities: [{ providerName: IDPS[l.idp], userId: l.subject }],
        email: l.email,
        emailVerified: true,
        ...(l.hostedDomain === undefined ? {} : { hostedDomain: l.hostedDomain }),
      };
    },
    globalSignOut: (username) => send("globalSignOut", username),
    deleteUser: (username) => send("deleteUser", username),
  };

  return {
    admin,
    users,
    signedOut,
    calls,
    hold,
    failOnce: (name: Name, error: Error) => failures.set(name, error),
    // 管理の呼び出し（globalSignOut・deleteUser）の数。getUser は数えない
    adminCalls: () => calls.filter((c) => !c.startsWith("getUser:")),
  };
}

// 人の token。擬似の Cognito の照らしが token の文字列から claim を引く（署名と期限の照らしは users.test.ts と core の範囲）
// 認証は JWT の形の token だけを Cognito の照らしへ回すため、3 つの区切りの形にする
const tokenOf = (l: LoginSpec): string => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(l.username).toString("base64url")}.c2ln`;

function world(logins: readonly LoginSpec[] = [X, Y]) {
  const table = fakeTable();
  const pool = fakePool(logins);
  // 振り分け・ハンドラー・照合が書いたログの行
  const lines: string[] = [];
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, (line) => lines.push(line));
  const run = { ms: T0 };
  const clock = createClock(() => run.ms);
  const claims = new Map<string, CognitoClaims>(
    logins.map((l) => [
      tokenOf(l),
      {
        sub: l.sub,
        username: l.username,
        authTime: l.authTime,
        originJti: `jti-${l.username}`,
      },
    ]),
  );
  const cognito: CognitoCheck = async (token) => {
    const value = claims.get(token);
    return value === undefined ? { ok: false, reason: "unauthorized", fault: "shape" } : { ok: true, value };
  };
  // 認証の読みの直後に 1 回だけ差し込む処理（認証を通した後にサインアウトが確定した場面を作る）
  let afterAuthRead: (() => Promise<void>) | null = null;
  const userReaders = createAuthReaders(table.db, pool.admin, IDPS);
  const readers: AuthReaders = {
    ...userReaders,
    async loginState(sub, sessionId) {
      const read = await userReaders.loginState(sub, sessionId);
      const hook = afterAuthRead;
      afterAuthRead = null;
      if (hook !== null) await hook();
      return read;
    },
    delegation: async () => null,
    machine: async () => null, mission: async () => null, connectedSession: async () => null,
  };
  const auth: AuthSetup = {
    cognito,
    webhookSecret: null,
    readers,
    clock,
  };
  const scope = createApiScope(table.db);
  // つなぐ流れの交換は、認可コード「code-<username>」をそのログインの token に替える
  const link: UserModuleDeps["link"] = {
    exchange: async ({ code }) => {
      const login = logins.find((l) => code === `code-${l.username}`);
      return login === undefined ? { ok: false } : { ok: true, accessToken: tokenOf(login) };
    },
    verify: (accessToken, expected) =>
      verifyLoginToLink(accessToken, expected, {
        ...auth,
        db: table.db,
        seatsOf: scope.seatsOf,
        log,
      }),
  };
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: createApiHandlers(
      {
        cognito: pool.admin,
        clock,
        config: CONFIG,
        link,
        log,
      },
      { github: null, visibleProjects: async () => [], answerResume: async () => ({ writes: [] }) },
      { send: async () => "unreachable", flags: { isOn: async () => true }, secrets: { put: async () => {}, remove: async () => {} }, secretPrefix: "" },
      { encrypt: async () => ({ ciphertext: new Uint8Array([1]) }), isPrivateRepository: async () => false },
    ),
    scope,
    auth,
    db: table.db,
    clock,
    log,
  };
  const call = (session: LoginSpec, operation: string, item: unknown): Promise<DispatchResult> =>
    dispatch(
      {
        endpoint: "user",
        channel: "screen",
        operation,
        token: tokenOf(session),
        items: [item],
        requestId: "req-1",
        remainingMs: () => 10_000,
      },
      deps,
    );
  // 要求全体の誤りはそのまま、アイテムの結果は 1 つ目を返す
  const first = async (session: LoginSpec, operation: string, item: unknown): Promise<unknown> => {
    const result = await call(session, operation, item);
    return result.kind === "items" ? result.items[0] : result;
  };
  return {
    table,
    pool,
    run,
    lines,
    first,
    setAfterAuthRead: (hook: () => Promise<void>) => (afterAuthRead = hook),
  };
}
type World = ReturnType<typeof world>;

const usersRows = (table: FakeTable) => table.rows("users");

// X で初めてサインインし、X のセッションから Y をつなぐ（login_links.create → logins.create の交換 → 確定）。
// 利用者はログイン X と Y の 2 つを持ち、Cognito の利用者は 2 つ
async function twoLogins(): Promise<World & { boundAt: Record<"x" | "y", string> }> {
  const w = world();
  expect(await w.first(X, "sessions.create", { start_new: true, idempotency_key: key(1) })).toMatchObject({ ok: true });
  const started = (await w.first(X, "login_links.create", {
    idp: "github",
    idempotency_key: key(2),
  })) as { ok: true; item: { link_id: string } };
  expect(started).toMatchObject({ ok: true });
  const state = started.item.link_id;
  expect(
    await w.first(X, "logins.create", {
      state,
      code: `code-${Y.username}`,
      idempotency_key: key(3),
    }),
  ).toEqual({
    ok: true,
    item: { idp: "github", account_label: Y.email, linked: false },
  });
  expect(
    await w.first(X, "logins.create", {
      state,
      confirm: true,
      idempotency_key: key(4),
    }),
  ).toEqual({
    ok: true,
    item: { idp: "github", account_label: Y.email, linked: true },
  });
  const self = (await w.first(X, "users.get", {})) as {
    ok: true;
    item: { logins: { idp: string; bound_auth_time: string }[] };
  };
  expect(self.item.logins).toHaveLength(2);
  const boundOf = (idp: string): string => self.item.logins.find((l) => l.idp === idp)?.bound_auth_time ?? "";
  return { ...w, boundAt: { x: boundOf("google"), y: boundOf("github") } };
}

const unlinkItem = (l: LoginSpec, boundAt: string, idempotencyKey: string, over: Record<string, unknown> = {}) => ({
  idp: l.idp,
  subject: l.subject,
  bound_auth_time: boundAt,
  idempotency_key: idempotencyKey,
  ...over,
});
const unlinked = (l: LoginSpec) => ({
  ok: true,
  item: { idp: l.idp, subject: l.subject },
});

// 管理の呼び出しが届くまで待つ（ハンドラーの中の非同期の暗号の計算を、回数でなく条件で待つ）
async function reach(reached: Promise<void>): Promise<void> {
  await reached;
}

describe("場面 (a): 2 つのログインの連携を同時に解除する（条件 67）", () => {
  it("A が予約を取り X を消して確定し、B は Cognito を呼ばずに 409 login_delete_in_progress。A の確定の後の B の解除は最後のログインの 409。残る Cognito の利用者は 1 つ", async () => {
    const w = await twoLogins();
    // 端末 A は Y のセッションから X の連携を、端末 B は Y のセッションから Y の連携を解除する。A が Cognito を呼ぶ間に B が届く
    const held = w.pool.hold("globalSignOut");
    const a = w.first(Y, "logins.delete", unlinkItem(X, w.boundAt.x, K1));
    await reach(held.reached);
    const callsBeforeB = w.pool.adminCalls().length;
    expect(await w.first(Y, "logins.delete", unlinkItem(Y, w.boundAt.y, K2))).toEqual(IN_PROGRESS_ELSEWHERE);
    expect(w.pool.adminCalls()).toHaveLength(callsBeforeB);
    held.release();
    expect(await a).toEqual(unlinked(X));
    expect(w.pool.adminCalls()).toEqual([`globalSignOut:${X.username}`, `deleteUser:${X.username}`]);

    // A の確定の後に B が改めて解除すると、login_count が 1 のため最後のログインの 409 で、Cognito を呼ばない（条件 68）
    expect(await w.first(Y, "logins.delete", unlinkItem(Y, w.boundAt.y, K3))).toEqual(LAST_LOGIN);
    expect(w.pool.adminCalls()).toHaveLength(2);
    expect([...w.pool.users.keys()]).toEqual([Y.username]);
  });
});

describe("場面 (b): 同じログインの連携を 2 つの要求が重なって解除する（条件 67）", () => {
  it.each([
    ["X のセッション", X],
    ["Y のセッション", Y],
  ])("要求 1 の確定の前に %s から届いた要求 2 は 409 login_delete_in_progress で、Cognito を呼ばない", async (_label, session) => {
    const w = await twoLogins();
    const held = w.pool.hold("globalSignOut");
    const first = w.first(Y, "logins.delete", unlinkItem(X, w.boundAt.x, K1));
    await reach(held.reached);
    expect(await w.first(session, "logins.delete", unlinkItem(X, w.boundAt.x, K2))).toEqual(IN_PROGRESS_ELSEWHERE);
    expect(w.pool.adminCalls()).toEqual([`globalSignOut:${X.username}`]);
    held.release();
    expect(await first).toEqual(unlinked(X));
    expect([...w.pool.users.keys()]).toEqual([Y.username]);
  });

  it("要求 1 の確定の後に X のセッションから届いた要求 2 は、要求全体の 401 session_ended（条件 68）", async () => {
    const w = await twoLogins();
    expect(await w.first(Y, "logins.delete", unlinkItem(X, w.boundAt.x, K1))).toEqual(unlinked(X));
    const calls = w.pool.adminCalls().length;
    expect(await w.first(X, "logins.delete", unlinkItem(X, w.boundAt.x, K2))).toEqual({ kind: "problem", status: 401, reason: "session_ended" });
    // 自分のログインの連携を解除された X のセッションは、ほかの操作でも 401 session_ended
    expect(await w.first(X, "users.get", {})).toEqual({
      kind: "problem",
      status: 401,
      reason: "session_ended",
    });
    expect(w.pool.adminCalls()).toHaveLength(calls);
    expect([...w.pool.users.keys()]).toEqual([Y.username]);
  });

  it("要求 1 の確定の後に Y のセッションから届いた要求 2 は、アイテムの 404 not_found で、K2 に保存される", async () => {
    const w = await twoLogins();
    expect(await w.first(Y, "logins.delete", unlinkItem(X, w.boundAt.x, K1))).toEqual(unlinked(X));
    const calls = w.pool.adminCalls().length;
    expect(await w.first(Y, "logins.delete", unlinkItem(X, w.boundAt.x, K2))).toEqual(refused(404, "not_found"));
    // 保存されたため、同じ K2 の結果の照会は同じ 404 を返す
    expect(await w.first(Y, "logins.delete", unlinkItem(X, w.boundAt.x, K2, { result_only: true }))).toEqual(refused(404, "not_found"));
    expect(w.pool.adminCalls()).toHaveLength(calls);
    expect([...w.pool.users.keys()]).toEqual([Y.username]);
  });
});

describe("場面 (c): Cognito の呼び出しが途中で失敗した後に、もう一度解除する（条件 67）", () => {
  it("削除の失敗で 503。予約が残り X はサインアウトしたまま残る。K1 の照会は in_progress から result_unknown へ、K3 はリースの期限の前は 409、後は引き継いで確定する", async () => {
    const w = await twoLogins();
    w.pool.failOnce(
      "deleteUser",
      Object.assign(new Error("throttled"), {
        name: "TooManyRequestsException",
      }),
    );
    expect(await w.first(Y, "logins.delete", unlinkItem(X, w.boundAt.x, K1))).toEqual({ kind: "problem", status: 503, reason: "unavailable" });
    expect([...w.pool.users.keys()].sort()).toEqual([X.username, Y.username].sort());
    expect(w.pool.signedOut.has(X.username)).toBe(true);
    const self = (await w.first(Y, "users.get", {})) as {
      item: { logins: { idp: string; delete_pending: boolean }[] };
    };
    expect(self.item.logins.find((l) => l.idp === "google")?.delete_pending).toBe(true);

    // K1 の結果の照会（フロントの送り直し）は、冪等キーのリースの期限の前は 409 in_progress、後は 409 result_unknown。連携の解除を実行しない
    const calls = w.pool.adminCalls().length;
    expect(await w.first(Y, "logins.delete", unlinkItem(X, w.boundAt.x, K1, { result_only: true }))).toEqual(refused(409, "in_progress"));
    w.run.ms = T0 + IDEMPOTENCY_LEASE_MS + 1;
    expect(await w.first(Y, "logins.delete", unlinkItem(X, w.boundAt.x, K1, { result_only: true }))).toEqual(refused(409, "result_unknown"));
    expect(w.pool.adminCalls()).toHaveLength(calls);

    // 利用者が X を改めて解除する（K3）。実行のリースの期限の前は 409 login_delete_in_progress で、Cognito を呼ばない
    expect(await w.first(Y, "logins.delete", unlinkItem(X, w.boundAt.x, K3))).toEqual(IN_PROGRESS_ELSEWHERE);
    expect(w.pool.adminCalls()).toHaveLength(calls);
    expect(w.pool.users.size).toBe(2);

    // 期限の後はリースを引き継ぎ、もう一度サインアウトさせて消し、確定する
    w.run.ms = T0 + LOGIN_DELETE_LEASE_MS + 1;
    expect(await w.first(Y, "logins.delete", unlinkItem(X, w.boundAt.x, key(0xa4)))).toEqual(unlinked(X));
    expect(w.pool.adminCalls().slice(calls)).toEqual([`globalSignOut:${X.username}`, `deleteUser:${X.username}`]);
    expect([...w.pool.users.keys()]).toEqual([Y.username]);
    const after = (await w.first(Y, "users.get", {})) as {
      item: { logins: unknown[] };
    };
    expect(after.item.logins).toHaveLength(1);
  });
});

describe("自分のログインの連携の解除と最後のログイン（条件 68）", () => {
  it("要求を送ったセッション自身のログインの連携を解除すると、次の要求は 401 session_ended", async () => {
    const w = await twoLogins();
    expect(await w.first(Y, "logins.delete", unlinkItem(Y, w.boundAt.y, K1))).toEqual(unlinked(Y));
    expect(await w.first(Y, "users.get", {})).toEqual({
      kind: "problem",
      status: 401,
      reason: "session_ended",
    });
    expect([...w.pool.users.keys()]).toEqual([X.username]);
  });

  it("ログインが 1 つだけの利用者の連携の解除は、予約を取らずに最後のログインの 409 で、Cognito を呼ばない", async () => {
    const w = world();
    expect(await w.first(X, "sessions.create", { start_new: true, idempotency_key: key(1) })).toMatchObject({ ok: true });
    const self = (await w.first(X, "users.get", {})) as {
      item: { user_id: string; logins: { bound_auth_time: string }[] };
    };
    const boundAt = self.item.logins[0]?.bound_auth_time ?? "";
    expect(await w.first(X, "logins.delete", unlinkItem(X, boundAt, K1))).toEqual(LAST_LOGIN);
    expect(w.pool.adminCalls()).toEqual([]);
    expect(
      w.table.row("users", {
        pk: `USER#${self.item.user_id}`,
        sk: "LOGIN_DELETE",
      }),
    ).toBeUndefined();
  });
});

describe("初めて見るログインの案内（#720）", () => {
  it("start_new の無い初めてのサインインは 409 first_signin で利用者の表に何も書かず、「新しく始める」（start_new）で初めて利用者を作る", async () => {
    const w = world();
    expect(await w.first(X, "sessions.create", { idempotency_key: K1 })).toEqual(refused(409, "first_signin"));
    expect(usersRows(w.table)).toEqual([]);

    const created = (await w.first(X, "sessions.create", { start_new: true, idempotency_key: K2 })) as { ok: true; item: { user_id: string } };
    expect(created).toMatchObject({ ok: true });
    expect(w.table.row("users", { pk: `USER#${created.item.user_id}`, sk: "USER" })).toBeDefined();
    // 作った後は start_new が無くても、同じ利用者に入る
    expect(await w.first(X, "sessions.create", { idempotency_key: K3 })).toEqual({ ok: true, item: { user_id: created.item.user_id } });
  });
});

describe("サインインに使った Google アカウントの会社（hd。#4195）", () => {
  const COMPANY: LoginSpec = { ...X, hostedDomain: "example.com" };
  const signIn = async (w: World, l: LoginSpec, n: number): Promise<string> => {
    const out = (await w.first(l, "sessions.create", { start_new: true, idempotency_key: key(n) })) as { ok: true; item: { user_id: string } };
    expect(out).toMatchObject({ ok: true });
    return out.item.user_id;
  };
  const domains = async (w: World, l: LoginSpec): Promise<unknown[]> => {
    const self = (await w.first(l, "users.get", {})) as { ok: true; item: { logins: Record<string, unknown>[] } };
    return self.item.logins.map((login) => login["hosted_domain"]);
  };
  const rowOf = (w: World, userId: string, l: LoginSpec) => w.table.row("users", { pk: `USER#${userId}`, sk: `LOGIN#${l.idp}#${l.subject}` });

  it("初めてのサインインでログインの行に保存し、users.get が本人に返す", async () => {
    const w = world([COMPANY]);
    const userId = await signIn(w, COMPANY, 1);
    expect(rowOf(w, userId, COMPANY)).toMatchObject({ hosted_domain: "example.com" });
    expect(await domains(w, COMPANY)).toEqual(["example.com"]);
  });

  it.each([
    ["hd の無い Google アカウント", X],
    ["GitHub", Y],
  ])("%s でもサインインでき、値は無い", async (_name, l) => {
    const w = world([l]);
    const userId = await signIn(w, l, 1);
    expect(rowOf(w, userId, l)).not.toHaveProperty("hosted_domain");
    expect(await domains(w, l)).toEqual([undefined]);
  });

  it("保存する前からある利用者は、サインインし直すと入り、会社が無くなれば外れる", async () => {
    const w = world([X]);
    const userId = await signIn(w, X, 1);
    w.pool.users.set(X.username, COMPANY);
    expect(await signIn(w, X, 2)).toBe(userId);
    expect(await domains(w, X)).toEqual(["example.com"]);
    w.pool.users.set(X.username, X);
    await signIn(w, X, 3);
    expect(rowOf(w, userId, X)).not.toHaveProperty("hosted_domain");
  });

  it("既にある利用者のサインインは、利用者プールを読めなくても通り、前の値を残す", async () => {
    const w = world([COMPANY]);
    const userId = await signIn(w, COMPANY, 1);
    w.pool.admin.getUser = async () => Promise.reject(new Error("down"));
    expect(await signIn(w, COMPANY, 2)).toBe(userId);
    expect(await domains(w, COMPANY)).toEqual(["example.com"]);
  });

  it("2 つ目の手段としてつないだ Google のログインにも保存する", async () => {
    // つなぐ流れは、始めた後のサインインだけを受ける
    const w = world([{ ...COMPANY, authTime: T0_SEC }, Y]);
    await signIn(w, Y, 1);
    const started = (await w.first(Y, "login_links.create", { idp: "google", idempotency_key: key(2) })) as { ok: true; item: { link_id: string } };
    const state = started.item.link_id;
    expect(await w.first(Y, "logins.create", { state, code: `code-${X.username}`, idempotency_key: key(3) })).toMatchObject({ ok: true });
    expect(await w.first(Y, "logins.create", { state, confirm: true, idempotency_key: key(4) })).toMatchObject({ ok: true });
    expect([...(await domains(w, Y))].sort()).toEqual(["example.com", undefined]);
  });
});

describe("初めてのサインインと送り直しの取り消しの照合（条件 77）", () => {
  // 要求 1 で X が初めてサインインした後、要求 2 が認証を通した直後にサインアウトが確定する
  async function signedOutDuring(idempotencyKey: string) {
    const w = world();
    expect(await w.first(X, "sessions.create", { start_new: true, idempotency_key: K1 })).toMatchObject({ ok: true });
    w.setAfterAuthRead(async () => {
      expect(await w.first(X, "sessions.delete", {})).toMatchObject({
        ok: true,
      });
    });
    const before = usersRows(w.table).filter((row) => !String(row["sk"]).startsWith("REVOKED#"));
    const result = await w.first(X, "sessions.create", {
      start_new: true,
      idempotency_key: idempotencyKey,
    });
    return { w, before, result };
  }

  it("4（同じ冪等キー）: 保存済みの成功を返さず 409 state_mismatch", async () => {
    const { w, result } = await signedOutDuring(K1);
    expect(result).toEqual(STATE_MISMATCH);
    expect(usersRows(w.table).some((row) => String(row["sk"]).startsWith("REVOKED#"))).toBe(true);
  });

  it("4′（別の冪等キー）: 409 state_mismatch で、利用者の表に何も書かない", async () => {
    const { w, before, result } = await signedOutDuring(K2);
    expect(result).toEqual(STATE_MISMATCH);
    const after = usersRows(w.table).filter((row) => !String(row["sk"]).startsWith("REVOKED#"));
    expect(after).toEqual(before);
  });
});

describe("チームの操作の認可の配線", () => {
  it("チームを作った人はそのチームを読め、席の無い別の利用者には 404 not_found", async () => {
    const w = world();
    expect(await w.first(X, "sessions.create", { start_new: true, idempotency_key: key(1) })).toMatchObject({ ok: true });
    expect(await w.first(Y, "sessions.create", { start_new: true, idempotency_key: key(2) })).toMatchObject({ ok: true });
    const created = (await w.first(X, "teams.create", {
      name: "acme",
      idempotency_key: key(3),
    })) as { ok: true; item: { team_id: string } };
    expect(created).toMatchObject({ ok: true });
    const teamId = created.item.team_id;
    // 偽の表の索引は本体と別に持つ（結果整合を真似る）ため、席の索引を本体の席の行から置く
    w.table.setIndex(
      "teams",
      "user-seats",
      w.table.rows("teams").filter((row) => String(row["sk"]).startsWith("SEAT#")),
    );
    expect(await w.first(X, "teams.get", { team_id: teamId })).toMatchObject({
      ok: true,
      item: { team_id: teamId, name: "acme" },
    });
    expect(await w.first(Y, "teams.get", { team_id: teamId })).toEqual(refused(404, "not_found"));
  });
});

describe("21 の操作の記録とログ（条件 49）", () => {
  // Z は GitHub の 3 つ目のログイン。X の利用者がつなぐ
  const Z: LoginSpec = { idp: "github", subject: "acme-github-2", sub: "acme-sub-z", username: "github_acme-sub-z", email: "lab@example.com", authTime: T0_SEC };

  it("読むだけでないどの操作を呼んでも、だれが・いつ・どの経路で・何をしたかの記録が 1 行残り、読むだけの操作は行を増やさず、token・認可コード・Cognito の sub と username・メールアドレスは記録にもログにも誤りの本文にも出ない", async () => {
    const w = world([X, Y, Z]);
    const called: string[] = [];
    const failures: unknown[] = [];
    // 1 つの要求を送り、その要求の記録（要約の行がちょうど 1 行。書いたアイテムの行は同じ記録の ID を持つ）が残ることを確かめて結果を返す。人の読むだけの要求は、行を増やさない
    const send = async (session: LoginSpec, operation: string, item: unknown): Promise<{ ok: true; item: Record<string, unknown> }> => {
      const seen = new Set(w.table.rows("audit").map((row) => JSON.stringify(row)));
      const result = await w.first(session, operation, item);
      const added = w.table.rows("audit").filter((row) => !seen.has(JSON.stringify(row)));
      called.push(operation);
      if (OPERATIONS.find((op) => op.name === operation)?.access === "read") {
        expect([operation, added]).toEqual([operation, []]);
        return result as { ok: true; item: Record<string, unknown> };
      }
      const summaries = added.filter((row) => row["item_index"] === undefined);
      expect([operation, summaries.length, new Set(added.map((row) => row["audit_id"])).size]).toEqual([operation, 1, 1]);
      // だれが・いつ・どの経路で・何をしたか
      expect(summaries[0]).toMatchObject({ operation, channel: "screen", actor: { kind: "human" } });
      expect(summaries[0]?.["at"]).toMatch(/Z$/);
      if ((result as { ok?: unknown }).ok !== true) failures.push(result);
      return result as { ok: true; item: Record<string, unknown> };
    };
    const seatIndex = () =>
      w.table.setIndex(
        "teams",
        "user-seats",
        w.table.rows("teams").filter((row) => String(row["sk"]).startsWith("SEAT#")),
      );

    await send(X, "sessions.create", { start_new: true, idempotency_key: key(1) });
    const y = await send(Y, "sessions.create", { start_new: true, idempotency_key: key(2) });
    const self = await send(X, "users.get", {});
    await send(X, "users.update", { display_name: "acme", locale: "ja", time_zone: "Asia/Tokyo", version: self.item["version"] });
    const started = await send(X, "login_links.create", { idp: "github", idempotency_key: key(3) });
    const state = started.item["link_id"];
    await send(X, "logins.create", { state, code: `code-${Z.username}`, idempotency_key: key(4) });
    await send(X, "logins.create", { state, confirm: true, idempotency_key: key(5) });
    const team = await send(X, "teams.create", { name: "acme", idempotency_key: key(6) });
    const teamId = team.item["team_id"];
    seatIndex();
    await send(X, "teams.list", {});
    const got = await send(X, "teams.get", { team_id: teamId });
    await send(X, "teams.update", { team_id: teamId, name: "acme-lab", version: got.item["version"] });
    const invited = await send(X, "invitations.create", { team_id: teamId, email: Y.email, role: "member", idempotency_key: key(7) });
    await send(X, "invitations.list", { team_id: teamId });
    await send(Y, "invitations.accept", { invitation_id: invited.item["invitation_id"], team_id: teamId, idempotency_key: key(8) });
    seatIndex();
    const seats = await send(X, "seats.list", { team_id: teamId });
    const seatOf = () => (seats as unknown as { items: { user_id: string; version: number }[] }).items.find((s) => s.user_id === y.item["user_id"]);
    await send(X, "seats.update", { team_id: teamId, user_id: y.item["user_id"], version: seatOf()?.version, role: "owner" });
    await send(X, "seats.delete", { team_id: teamId, user_id: y.item["user_id"], version: (seatOf()?.version ?? 0) + 1 });
    // 残る持ち主が自分だけなので、自分で抜けるのは 409 last_owner（#621）
    expect(await send(X, "seats.leave", { team_id: teamId })).toEqual(refused(409, "last_owner"));
    // 受け済みの招待の取り下げは 409 invitation_accepted（誤りの本文に値を出さないことを確かめる）
    expect(await send(X, "invitations.delete", { team_id: teamId, invitation_id: invited.item["invitation_id"] })).toEqual(refused(409, "invitation_accepted"));
    const logins = (await w.first(X, "users.get", {})) as { item: { logins: { idp: string; subject: string; bound_auth_time: string }[] } };
    const zLogin = logins.item.logins.find((l) => l.subject === Z.subject);
    await send(X, "logins.delete", { idp: "github", subject: Z.subject, bound_auth_time: zLogin?.bound_auth_time, idempotency_key: key(9) });
    // 持ち主がチームを消し、席の無くなった Y が退会する（#131）
    const current = (await w.first(X, "teams.get", { team_id: teamId })) as { item: { version: number } };
    expect(await send(X, "teams.delete", { team_id: teamId, version: current.item.version })).toEqual({ ok: true, item: { team_id: teamId } });
    const ySelf = (await w.first(Y, "users.get", {})) as { item: { version: number } };
    expect(await send(Y, "users.delete", { version: ySelf.item.version, idempotency_key: key(10) })).toEqual({ ok: true, item: { user_id: y.item["user_id"] } });
    await send(X, "sessions.delete", {});

    expect([...new Set(called)].sort()).toEqual(
      OPERATIONS.filter((op) => op.owner === "#4")
        .map((op) => op.name)
        .sort(),
    );
    expect(failures).toEqual([refused(409, "last_owner"), refused(409, "invitation_accepted")]);
    const secrets = [...[X, Y, Z].flatMap((l) => [tokenOf(l), l.sub, l.username, l.email, `code-${l.username}`])];
    const outputs = [...w.lines, JSON.stringify(w.table.rows("audit")), JSON.stringify(failures)];
    expect(secrets.filter((secret) => outputs.some((text) => text.includes(secret)))).toEqual([]);
  });
});

describe("invitations.accept の認可は対象を指さず、ハンドラーが宛先を照らす（request-65 の条件）", () => {
  // Z は招待の宛先と違うメールのログイン
  const Z: LoginSpec = { idp: "github", subject: "acme-github-2", sub: "acme-sub-z", username: "github_acme-sub-z", email: "lab@example.com", authTime: T0_SEC };

  // X がチームを作り、Y のメールへ招待する。Y と Z はサインイン済みで、どちらも席を持たない
  async function invitedWorld() {
    const w = world([X, Y, Z]);
    for (const [l, n] of [[X, 1], [Y, 2], [Z, 3]] as const) expect(await w.first(l, "sessions.create", { start_new: true, idempotency_key: key(n) })).toMatchObject({ ok: true });
    const team = (await w.first(X, "teams.create", { name: "acme", idempotency_key: key(4) })) as { item: { team_id: string } };
    const teamId = team.item.team_id;
    w.table.setIndex("teams", "user-seats", w.table.rows("teams").filter((row) => String(row["sk"]).startsWith("SEAT#")));
    const invite = async (n: number): Promise<string> => {
      const invited = (await w.first(X, "invitations.create", { team_id: teamId, email: Y.email, role: "member", idempotency_key: key(n) })) as { item: { invitation_id: string } };
      return invited.item.invitation_id;
    };
    const accept = (l: LoginSpec, invitationId: string, n: number) => w.first(l, "invitations.accept", { invitation_id: invitationId, team_id: teamId, idempotency_key: key(n) });
    const seats = () => w.table.rows("teams").filter((row) => String(row["sk"]).startsWith("SEAT#")).length;
    return { w, teamId, invite, accept, seats };
  }

  it("宛先のメールが一致しない利用者は 404 not_found で、席は増えない", async () => {
    const { invite, accept, seats } = await invitedWorld();
    const invitationId = await invite(5);
    const before = seats();
    expect(await accept(Z, invitationId, 6)).toEqual(refused(404, "not_found"));
    expect(seats()).toBe(before);
  });

  it("取り下げた招待は、宛先の利用者にも 409 invitation_withdrawn で、席は増えない", async () => {
    const { w, teamId, invite, accept, seats } = await invitedWorld();
    const invitationId = await invite(5);
    expect(await w.first(X, "invitations.delete", { team_id: teamId, invitation_id: invitationId })).toMatchObject({ ok: true });
    const before = seats();
    expect(await accept(Y, invitationId, 6)).toEqual(refused(409, "invitation_withdrawn"));
    expect(seats()).toBe(before);
  });

  it("期限を過ぎた招待は、宛先の利用者にも 409 invitation_expired で、席は増えない", async () => {
    const { w, invite, accept, seats } = await invitedWorld();
    const invitationId = await invite(5);
    const before = seats();
    w.run.ms = T0 + INVITATION_TTL_MS + 1;
    expect(await accept(Y, invitationId, 6)).toEqual(refused(409, "invitation_expired"));
    expect(seats()).toBe(before);
  });
});
