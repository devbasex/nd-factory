import { createHash } from "node:crypto";
import { API_FUNCTION_TIMING } from "@nd-factory/contracts/api-timing";
import { operationByName } from "@nd-factory/contracts/operations";
import { readRow, writeRow } from "@nd-factory/contracts/row-codec";
import { itemFingerprintOf } from "@nd-factory/contracts/request-body";
import { cognitoSubjectCodec, loginCodec, loginDeleteCodec, loginLinkCodec, sessionRevocationCodec, userCodec, type LoginDeleteRow } from "@nd-factory/contracts/rows/users";
import { ACCESS_TOKEN_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import {
  authenticate,
  SESSION_DELETE_EXPIRED_GRACE_MS,
  SESSION_REVOKED_KEEP_MS,
  type AuthDeps,
  type AuthSetup,
  type CognitoAdmin,
  type CognitoAdminUser,
  type CognitoLogin,
  type Principal,
} from "@nd-factory/core/auth";
import type { LinkExpectation, LinkVerdict } from "@nd-factory/core/auth/verify-login-link";
import { createClock } from "@nd-factory/core/clock";
import { writeAtomically, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { dispatch, type DispatchDeps, type DispatchResult, type Handler, type HandlerContext, type RequesterVerdict } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { IDEMPOTENCY_LEASE_MS, LOGIN_DELETE_LEASE_MS } from "@nd-factory/core/idempotency";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it, vi } from "vitest";
import { fakeScope } from "../../../../packages/core/test/fakes/scope.ts";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createUserHandlers, type UserModuleConfig, type UserModuleDeps } from "../../src/modules/users/index.ts";
import { createAuthReaders } from "../../src/modules/users/readers.ts";
import { loginLinksCreateHandler, loginsCreateHandler, LOGIN_LINK_TTL_MS } from "../../src/modules/users/link.ts";
import { guideModeOfUser, usersGetHandler, usersUpdateHandler } from "../../src/modules/users/profile.ts";
import { sessionsCreateHandler, sessionsDeleteHandler } from "../../src/modules/users/sessions.ts";
import { load } from "../../src/modules/users/load.ts";
import { deleteCognitoUser, loginsDeleteHandler, planUnlink } from "../../src/modules/users/unlink.ts";
import { buildFirstSignin, buildLink, buildRelink, buildReservation, buildUnlink, type Loaded, type RelinkRead, type UnlinkRead } from "../../src/modules/users/writes.ts";

// DynamoDB と Cognito には触れない。表は偽の表（トランザクションは全件の条件を照らしてから書く）、Cognito は差し替えた偽物

const NOW = Date.parse("2026-12-10T03:04:05.000Z");
const NOW_ISO = new Date(NOW).toISOString();
const AUTH_SEC = NOW / 1000 - 60;
const AUTH_ISO = new Date(AUTH_SEC * 1000).toISOString();
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const UUID_A = "6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b";
const UUID_B = "7f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5c";
const USER_ID = "usr_01890a5d-ac96-774b-bcce-000000000001" as Id<"usr">;

const clock = createClock(() => NOW);
const IDPS = { google: "Google", github: "github" } as const;
const CONFIG: UserModuleConfig = {
  appClientId: "acme-client",
  authorizeUrl: "https://login.example.com/oauth2/authorize",
  tokenUrl: "https://login.example.com/oauth2/token",
  webOrigin: "https://app.example.com",
  idpNames: IDPS,
  enabledIdps: ["google", "github"],
  loginPrompts: { google: null, github: null },
};
const PROMPTS = { google: "select_account", github: "login" } as const;
const noCognito: CognitoAdmin = {
  getUser: async () => {
    throw new Error("呼ばれない");
  },
  globalSignOut: async () => {
    throw new Error("呼ばれない");
  },
  deleteUser: async () => {
    throw new Error("呼ばれない");
  },
};
const noLink = {
  exchange: async () => {
    throw new Error("呼ばれない");
  },
  verify: async () => {
    throw new Error("呼ばれない");
  },
};
const deps: UserModuleDeps = { cognito: noCognito, clock, config: CONFIG, link: noLink };

const login = (over: Partial<CognitoLogin> = {}): CognitoLogin => ({
  cognitoSub: "acme-sub-a",
  username: "google_acme-sub-a",
  sessionId: "acme-jti-a",
  idp: "google",
  subject: "acme-google-1",
  authTime: AUTH_SEC,
  accountLabel: "ops@example.com",
  emailVerified: true,
  ...over,
});

const ctxOf = (table: FakeTable, principal: Principal, over: Partial<HandlerContext> = {}): HandlerContext =>
  ({
    principal,
    authz: { decision: "allow", projectId: null, role: null },
    clock,
    db: table.db,
    sessionRevokedAt: null,
    checkRequester: (async () => true) as unknown as HandlerContext["checkRequester"],
    attemptId: "attempt",
    requestScope: new Map(),
    ...over,
  }) as HandlerContext;

const newcomer = (table: FakeTable, l: CognitoLogin) => ctxOf(table, { kind: "newcomer", login: l });
const humanOf = (userId: Id<"usr">, over: { cognitoSub?: string; sessionId?: string } = {}): Principal => ({
  kind: "human",
  userId,
  cognitoSub: over.cognitoSub ?? "acme-sub-a",
  sessionId: over.sessionId ?? "acme-jti-a",
  boundAuthTime: AUTH_ISO,
  authTime: AUTH_SEC,
});

const create = (table: FakeTable, principal: Principal) => sessionsCreateHandler(deps)({ idempotency_key: UUID_A, start_new: true }, ctxOf(table, principal));
const commit = (table: FakeTable, writes: readonly TransactItem[]) => writeAtomically(table.db, writes);
const userIdOf = (out: { result: unknown }) => (out.result as { item: { user_id: Id<"usr"> } }).item.user_id;
const STATE_MISMATCH = { ok: false, status: 409, reason: "state_mismatch" };

// 初回のサインインを確定させた表
async function signedIn(over: Partial<CognitoLogin> = {}): Promise<{ table: FakeTable; userId: Id<"usr"> }> {
  const table = fakeTable();
  const out = await sessionsCreateHandler(deps)({ idempotency_key: UUID_A, start_new: true }, newcomer(table, login(over)));
  expect((await commit(table, out.writes)).ok).toBe(true);
  return { table, userId: userIdOf(out) };
}

const usersRows = (table: FakeTable) => table.rows("users");
const bindingKey = (sub: string) => ({ pk: `COGNITO#${sub}`, sk: "COGNITO" });

function seedReservation(table: FakeTable, userId: Id<"usr">, idp: "google" | "github", subject: string, version = 1): void {
  table.seed(
    "users",
    writeRow(loginDeleteCodec, {
      schema_version: 1,
      version,
      incarnation: INC,
      user_id: userId,
      idp,
      subject,
      cognito_sub: "acme-sub-x",
      reserved_at: NOW_ISO,
      attempt_id: UUID_A,
      lease_key: UUID_B,
      lease_until: new Date(NOW + 60_000).toISOString(),
    }),
  );
}

describe("buildFirstSignin", () => {
  it("利用者・ログインの組・一意の行・対応の行の 4 件を、行が無いときだけ書く条件で組む（条件 1）", () => {
    const writes = buildFirstSignin(login(), USER_ID, NOW_ISO);
    expect(writes).toHaveLength(4);
    for (const w of writes) {
      expect(w.table).toBe("users");
      expect(w.op).toBe("put");
      expect(w.condition).toEqual({ kind: "not_exists", path: "pk" });
      expect(w.onConflict).toBe("state_mismatch");
    }
    const byKey = Object.fromEntries(writes.map((w) => [`${w.key.pk}|${w.key.sk}`, w.item]));
    expect(byKey[`USER#${USER_ID}|USER`]).toMatchObject({ user_id: USER_ID, login_count: 1, display_name: "", created_at: NOW_ISO, version: 1 });
    expect(byKey[`USER#${USER_ID}|LOGIN#google#acme-google-1`]).toMatchObject({
      user_id: USER_ID,
      idp: "google",
      subject: "acme-google-1",
      cognito_sub: "acme-sub-a",
      bound_auth_time: AUTH_ISO,
      linked_at: NOW_ISO,
      account_label: "ops@example.com",
      email_verified: true,
    });
    expect(byKey["LOGIN#google#acme-google-1|LOGIN"]).toMatchObject({ user_id: USER_ID, cognito_sub: "acme-sub-a", bound_auth_time: AUTH_ISO });
    expect(byKey["COGNITO#acme-sub-a|COGNITO"]).toMatchObject({ cognito_sub: "acme-sub-a", cognito_username: "google_acme-sub-a", idp: "google", subject: "acme-google-1", user_id: USER_ID, bound_auth_time: AUTH_ISO });
  });

  it("メールを返さない IdP のログインの組は account_label の列を持たない", () => {
    const writes = buildFirstSignin(login({ accountLabel: null, emailVerified: false }), USER_ID, NOW_ISO);
    const row = writes.find((w) => w.key.sk === "LOGIN#google#acme-google-1")?.item;
    expect(row).toBeDefined();
    expect(Object.hasOwn(row ?? {}, "account_label")).toBe(false);
    expect(row).toMatchObject({ email_verified: false });
  });

  it("同じ書き込みを 2 回確定すると、2 回目は行を増やさず state_mismatch で外れる", async () => {
    const table = fakeTable();
    const writes = buildFirstSignin(login(), USER_ID, NOW_ISO);
    expect((await commit(table, writes)).ok).toBe(true);
    const before = usersRows(table);
    const second = await commit(table, buildFirstSignin(login(), USER_ID, NOW_ISO));
    expect(second.ok).toBe(false);
    expect(usersRows(table)).toEqual(before);
  });
});

describe("sessionsCreateHandler", () => {
  it("初めて見るログインで start_new が無ければ、利用者を作らず何も書かずに 409 first_signin（#720）", async () => {
    const table = fakeTable();
    const out = await sessionsCreateHandler(deps)({ idempotency_key: UUID_A }, newcomer(table, login()));
    expect(out.result).toEqual({ ok: false, status: 409, reason: "first_signin" });
    expect(out.writes).toEqual([]);
    expect(out.createdUserId).toBeUndefined();
  });

  it("既に結んだログインは start_new が無くても、その利用者に入る（#720）", async () => {
    const { table, userId } = await signedIn();
    const out = await sessionsCreateHandler(deps)({ idempotency_key: UUID_B }, newcomer(table, login()));
    expect(out.result).toEqual({ ok: true, item: { user_id: userId } });
    expect(out.createdUserId).toBeUndefined();
  });

  it("初めてのサインイン: 4 行を書き、利用者の ID（usr_ の頭）と createdUserId を返し、確定すると 4 行になる（条件 1）", async () => {
    const table = fakeTable();
    const out = await create(table, { kind: "newcomer", login: login() });
    expect(out.writes).toHaveLength(4);
    const userId = userIdOf(out);
    expect(userId.startsWith("usr_")).toBe(true);
    expect(out.createdUserId).toBe(userId);
    expect(out.result).toEqual({ ok: true, item: { user_id: userId } });
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect(usersRows(table)).toHaveLength(4);
    expect(table.row("users", bindingKey("acme-sub-a"))).toMatchObject({ user_id: userId });
  });

  it("GitHub の初めてのサインインも同じ 4 行を書き、ログインの組と一意の行の IdP の名前は github になる（条件 1）", async () => {
    const table = fakeTable();
    const gh = login({ cognitoSub: "acme-sub-g", username: "github_acme-sub-g", idp: "github", subject: "acme-github-1" });
    const out = await create(table, { kind: "newcomer", login: gh });
    const userId = userIdOf(out);
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect(usersRows(table)).toHaveLength(4);
    expect(table.row("users", { pk: `USER#${userId}`, sk: "LOGIN#github#acme-github-1" })).toMatchObject({ idp: "github", subject: "acme-github-1" });
    expect(table.row("users", { pk: "LOGIN#github#acme-github-1", sk: "LOGIN" })).toMatchObject({ user_id: userId });
    expect(table.row("users", bindingKey("acme-sub-g"))).toMatchObject({ user_id: userId, idp: "github" });
  });

  it("2 回目のサインイン（既に結んだ人）: 書き込みを持たず、同じ利用者を返す。行は増えない（条件 3）", async () => {
    const { table, userId } = await signedIn();
    const before = usersRows(table);
    const out = await create(table, humanOf(userId));
    expect(out.writes).toEqual([]);
    expect(out.result).toEqual({ ok: true, item: { user_id: userId } });
    expect(out.createdUserId).toBeUndefined();
    expect(usersRows(table)).toEqual(before);
  });

  it("冪等キーを送り直しても（結んだ後の同じ sub で入り直す）2 人目の利用者を作らず、同じ利用者の成功を返す。書き込みは対応の行の照合 1 件だけ（条件 5・72）", async () => {
    const { table, userId } = await signedIn();
    const before = usersRows(table);
    const out = await create(table, { kind: "newcomer", login: login() });
    expect(out.result).toEqual({ ok: true, item: { user_id: userId } });
    expect(out.createdUserId).toBeUndefined();
    expect(out.writes).toHaveLength(1);
    expect(out.writes[0]).toMatchObject({ table: "users", op: "check", key: bindingKey("acme-sub-a") });
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect(usersRows(table)).toEqual(before);
  });

  it("auth_time が bound_auth_time と同じなら受ける（境）", async () => {
    const { table, userId } = await signedIn();
    const out = await create(table, { kind: "newcomer", login: login({ authTime: AUTH_SEC }) });
    expect(out.result).toEqual({ ok: true, item: { user_id: userId } });
  });

  it("結んだ時より前にサインインした古いセッションは、何も書かずに 409 state_mismatch（条件 73）", async () => {
    const { table } = await signedIn();
    const before = usersRows(table);
    const out = await create(table, { kind: "newcomer", login: login({ authTime: AUTH_SEC - 1 }) });
    expect(out.result).toEqual(STATE_MISMATCH);
    expect(out.writes).toEqual([]);
    expect(out.createdUserId).toBeUndefined();
    expect(usersRows(table)).toEqual(before);
  });

  it("対応の行の照合は、読んだ後に結び付きが変わると外れて何も書かない（条件 72）", async () => {
    const { table } = await signedIn();
    const out = await create(table, { kind: "newcomer", login: login() });
    table.remove("users", bindingKey("acme-sub-a"));
    const outcome = await commit(table, out.writes);
    expect(outcome).toMatchObject({ ok: false, failed: [{ index: 0, onConflict: "state_mismatch" }] });
    expect(table.row("users", bindingKey("acme-sub-a"))).toBeUndefined();
  });

  it("同じ IdP のアカウントの並んだ初回: 書く前の読みの後に別の要求が先に結ぶと、後の確定は state_mismatch で外れて何も足さない", async () => {
    const table = fakeTable();
    const first = await create(table, { kind: "newcomer", login: login() });
    const second = await create(table, { kind: "newcomer", login: login({ cognitoSub: "acme-sub-b", username: "google_acme-sub-b" }) });
    expect((await commit(table, first.writes)).ok).toBe(true);
    const before = usersRows(table);
    const lost = await commit(table, second.writes);
    expect(lost.ok).toBe(false);
    if (!lost.ok) expect(lost.failed.every((f) => f.onConflict === "state_mismatch")).toBe(true);
    expect(usersRows(table)).toEqual(before);
  });

  it("取り消しの行を自分で照合しない: どの場合の書き込みにも取り消しの行（REVOKED#）の件が入らない（条件 71。照合は dispatch が足す）", async () => {
    const table = fakeTable();
    const first = await create(table, { kind: "newcomer", login: login() });
    expect((await commit(table, first.writes)).ok).toBe(true);
    const userId = userIdOf(first);
    const existing = await create(table, { kind: "newcomer", login: login() });
    const relink = await create(table, { kind: "newcomer", login: login({ cognitoSub: "acme-sub-b", username: "google_acme-sub-b", authTime: AUTH_SEC + 30 }) });
    const human = await create(table, humanOf(userId));
    for (const out of [first, existing, relink, human]) {
      expect(out.writes.some((w) => String(w.key.sk).startsWith("REVOKED#"))).toBe(false);
    }
  });

  describe("付け替え（Cognito の利用者が作り直された後の入り直し。条件 18）", () => {
    const relogin = (over: Partial<CognitoLogin> = {}) => login({ cognitoSub: "acme-sub-b", username: "google_acme-sub-b", sessionId: "acme-jti-b", authTime: AUTH_SEC + 30, ...over });

    it("同じ利用者へ新しい sub を結び直す。前の対応の行を消し、利用者の行と login_count は変えない", async () => {
      const { table, userId } = await signedIn();
      const userBefore = table.row("users", { pk: `USER#${userId}`, sk: "USER" });
      const out = await create(table, { kind: "newcomer", login: relogin() });
      expect(out.result).toEqual({ ok: true, item: { user_id: userId } });
      expect(out.createdUserId).toBeUndefined();
      expect((await commit(table, out.writes)).ok).toBe(true);
      expect(table.row("users", bindingKey("acme-sub-a"))).toBeUndefined();
      expect(table.row("users", bindingKey("acme-sub-b"))).toMatchObject({ user_id: userId, cognito_username: "google_acme-sub-b", bound_auth_time: new Date((AUTH_SEC + 30) * 1000).toISOString() });
      expect(table.row("users", { pk: `USER#${userId}`, sk: "LOGIN#google#acme-google-1" })).toMatchObject({ cognito_sub: "acme-sub-b", bound_auth_time: new Date((AUTH_SEC + 30) * 1000).toISOString(), version: 2 });
      expect(table.row("users", { pk: "LOGIN#google#acme-google-1", sk: "LOGIN" })).toMatchObject({ user_id: userId, cognito_sub: "acme-sub-b", version: 2 });
      expect(table.row("users", { pk: `USER#${userId}`, sk: "USER" })).toEqual(userBefore);
      // 利用者・ログインの組・一意の行・対応の行の 4 行のまま
      expect(usersRows(table)).toHaveLength(4);
    });

    it("そのログインの解除の予約があれば、書き込みを組まずに 409 state_mismatch（新しい利用者も作らない）", async () => {
      const { table, userId } = await signedIn();
      seedReservation(table, userId, "google", "acme-google-1");
      const before = usersRows(table);
      const out = await create(table, { kind: "newcomer", login: relogin() });
      expect(out.result).toEqual(STATE_MISMATCH);
      expect(out.writes).toEqual([]);
      expect(out.createdUserId).toBeUndefined();
      expect(usersRows(table)).toEqual(before);
    });

    it("別のログインの解除の予約があれば付け替える。予約の行が読んだ version のままであることを照合に入れる", async () => {
      const { table, userId } = await signedIn();
      seedReservation(table, userId, "github", "acme-github-1", 3);
      const out = await create(table, { kind: "newcomer", login: relogin() });
      expect(out.result).toEqual({ ok: true, item: { user_id: userId } });
      const guard = out.writes.find((w) => w.key.sk === "LOGIN_DELETE");
      expect(guard).toMatchObject({ op: "check", onConflict: "state_mismatch" });
      expect((await commit(table, out.writes)).ok).toBe(true);
      // 組んだ後に予約の行が変わると、照合が外れて何も書かない
      const again = await signedIn();
      seedReservation(again.table, again.userId, "github", "acme-github-1", 3);
      const planned = await create(again.table, { kind: "newcomer", login: relogin() });
      seedReservation(again.table, again.userId, "github", "acme-github-1", 4);
      const before = usersRows(again.table);
      expect((await commit(again.table, planned.writes)).ok).toBe(false);
      expect(usersRows(again.table)).toEqual(before);
    });

    it("組んだ後に前の対応の行が消えるか変わると、確定は外れて何も書かない", async () => {
      const { table } = await signedIn();
      const out = await create(table, { kind: "newcomer", login: relogin() });
      table.remove("users", bindingKey("acme-sub-a"));
      const before = usersRows(table);
      expect((await commit(table, out.writes)).ok).toBe(false);
      expect(usersRows(table)).toEqual(before);
    });

    it("組んだ後に別の要求が同じ新しい sub を先に結ぶと、確定は外れる", async () => {
      const { table } = await signedIn();
      const out = await create(table, { kind: "newcomer", login: relogin() });
      const racing = await create(table, { kind: "newcomer", login: relogin() });
      expect((await commit(table, racing.writes)).ok).toBe(true);
      expect((await commit(table, out.writes)).ok).toBe(false);
    });
  });
});

describe("buildRelink", () => {
  const loaded = <L>(row: L, raw: Record<string, unknown>): Loaded<L> => {
    const stored = { kind: "value", value: 1 } as const;
    return { row, raw, stored: { schema_version: { kind: "value", value: 1 }, version: stored, incarnation: { kind: "value", value: INC } } };
  };

  it("前の対応の行が無いときは、その行の削除を組まない（無ければ照合しない）", async () => {
    const { table, userId } = await signedIn();
    const rawOf = (pk: string, sk: string) => table.row("users", { pk, sk }) as Record<string, unknown>;
    const subjectRaw = rawOf("LOGIN#google#acme-google-1", "LOGIN");
    const loginRaw = rawOf(`USER#${userId}`, "LOGIN#google#acme-google-1");
    const userRaw = rawOf(`USER#${userId}`, "USER");
    const read: RelinkRead = {
      subject: loaded(subjectRaw as never, subjectRaw),
      login: loaded(loginRaw as never, loginRaw),
      previousBinding: null,
      user: loaded(userRaw as never, userRaw),
      reservation: null,
    };
    const writes = buildRelink(login({ cognitoSub: "acme-sub-b", username: "google_acme-sub-b", authTime: AUTH_SEC + 30 }), read, NOW_ISO);
    expect(writes.some((w) => w.op === "delete")).toBe(false);
    // 新しい対応の行・ログインの組・一意の行・予約が無いことの照合の 4 件
    expect(writes).toHaveLength(4);
    expect(writes.find((w) => w.key.sk === "LOGIN_DELETE")).toMatchObject({ op: "check", condition: { kind: "not_exists", path: "pk" } });
  });
});

describe("sessionsDeleteHandler", () => {
  const revokeCtx = (table: FakeTable, over: Partial<HandlerContext> = {}) => ctxOf(table, humanOf(USER_ID), over);

  it("取り消しの行を、expire_at = revoked_at + SESSION_REVOKED_KEEP_MS（秒）で、無いときだけ書く（条件 6・78）", async () => {
    const table = fakeTable();
    const out = await sessionsDeleteHandler(deps)({}, revokeCtx(table));
    expect(out.result).toEqual({ ok: true, item: { revoked_at: NOW_ISO } });
    expect(out.writes.filter(({ op }) => op === "put")).toHaveLength(1);
    expect(out.writes[0]).toMatchObject({ table: "users", op: "put", condition: { kind: "not_exists", path: "pk" } });
    expect(out.writes[0]?.item).toMatchObject({ cognito_sub: "acme-sub-a", session_id: "acme-jti-a", revoked_at: NOW_ISO, expire_at: Math.floor((NOW + SESSION_REVOKED_KEEP_MS) / 1000) });
    expect(out.writes[0]?.key).toEqual({ pk: "COGNITO#acme-sub-a", sk: "REVOKED#acme-jti-a" });
    expect((await commit(table, out.writes)).ok).toBe(true);
  });

  it("確定の後に、そのサインインで開いたセッションのエディターを閉じる", async () => {
    const table = fakeTable();
    const closed: unknown[] = [];
    const out = await sessionsDeleteHandler({ ...deps, closeEditors: async (_db, userId, opener) => closed.push([userId, opener]) })({}, revokeCtx(table));
    expect(closed).toEqual([]);
    await out.afterCommit?.();
    expect(closed).toEqual([[USER_ID, { cognitoSub: "acme-sub-a", sessionId: "acme-jti-a" }]]);
  });

  it("取り消しの行が既にあれば（ctx.sessionRevokedAt）書かずに、その時刻を成功で返す（条件 6）", async () => {
    const table = fakeTable();
    const first = "2026-12-01T00:00:00.000Z";
    const out = await sessionsDeleteHandler(deps)({}, revokeCtx(table, { sessionRevokedAt: first }));
    expect(out.result).toEqual({ ok: true, item: { revoked_at: first } });
    expect(out.writes).toEqual([]);
  });

  it("並んだ取り消しに負けたら（書く条件が外れる）、既にある行の revoked_at を返す", async () => {
    const table = fakeTable();
    const out = await sessionsDeleteHandler(deps)({}, revokeCtx(table));
    const existing = writeRow(sessionRevocationCodec, { schema_version: 1, incarnation: INC, cognito_sub: "acme-sub-a", session_id: "acme-jti-a", revoked_at: "2026-12-10T03:00:00.000Z", expire_at: 1_900_000_000 });
    expect(out.writes[0]?.onConflict).toBe("return_existing");
    const conflict = out.conflicts?.[0];
    expect(conflict).toBeDefined();
    expect(conflict && "existing" in conflict ? conflict.existing(existing) : null).toEqual({ ok: true, item: { revoked_at: "2026-12-10T03:00:00.000Z" } });
  });

  it("サインインの直後に取り消したセッションで、猶予の終わりの 1 秒前に送り直しても同じ revoked_at を返す（条件 79）", async () => {
    // サインインと取り消しが同じ時刻のとき、取り消しの行の期限は最も早い。最後の access token の期限は、refresh で取り直した最後の token の期限（サインインから refresh の寿命の後）
    const table = fakeTable();
    const out = await sessionsDeleteHandler(deps)({}, revokeCtx(table));
    expect((await commit(table, out.writes)).ok).toBe(true);
    const lastAccessExp = NOW + 30 * 86_400_000 + ACCESS_TOKEN_LIFETIME_MS;
    const graceEnd = lastAccessExp + SESSION_DELETE_EXPIRED_GRACE_MS;
    // 擬似の表: 期限（expire_at）を過ぎた行を消す
    const sweep = (atMs: number) => {
      for (const row of usersRows(table)) if (typeof row["expire_at"] === "number" && row["expire_at"] * 1000 <= atMs) table.remove("users", { pk: String(row["pk"]), sk: String(row["sk"]) });
    };
    sweep(graceEnd - 1000);
    const readers = createAuthReaders(table.db, noCognito, IDPS);
    const { revocation } = await readers.loginState("acme-sub-a", "acme-jti-a");
    expect(revocation).toEqual({ revokedAt: NOW_ISO });
    const again = await sessionsDeleteHandler(deps)({}, revokeCtx(table, { sessionRevokedAt: revocation?.revokedAt ?? null }));
    expect(again.result).toEqual({ ok: true, item: { revoked_at: NOW_ISO } });
    expect(again.writes).toEqual([]);
  });
});

describe("createAuthReaders", () => {
  const cognitoUser = (over: Partial<CognitoAdminUser> = {}): CognitoAdminUser => ({
    sub: "acme-sub-a",
    identities: [{ providerName: "Google", userId: "acme-google-1" }],
    email: "ops@example.com",
    emailVerified: true,
    ...over,
  });
  const adminOf = (user: CognitoAdminUser | null): CognitoAdmin => ({ ...noCognito, getUser: async () => user });

  it("userOfSubject: 対応の行から利用者と bound_auth_time を引く。行が無ければ null", async () => {
    const { table, userId } = await signedIn();
    const readers = createAuthReaders(table.db, noCognito, IDPS);
    expect(await readers.userOfSubject("acme-sub-a")).toEqual({ userId, boundAuthTime: AUTH_ISO });
    expect(await readers.userOfSubject("acme-sub-none")).toBeNull();
    // 強い整合で読む
    expect(table.reads.every((r) => r.consistent)).toBe(true);
  });

  it("loginState: 対応の行と、そのセッションの取り消しの行を返す。取り消しの行は expire_at を過ぎていても返し、別のセッションのものは返さない", async () => {
    const { table, userId } = await signedIn();
    table.seed("users", writeRow(sessionRevocationCodec, { schema_version: 1, incarnation: INC, cognito_sub: "acme-sub-a", session_id: "acme-jti-a", revoked_at: NOW_ISO, expire_at: 1_000_000_000 }));
    const readers = createAuthReaders(table.db, noCognito, IDPS);
    const binding = { userId, boundAuthTime: AUTH_ISO };
    const query = vi.spyOn(table.db, "query");
    expect(await readers.loginState("acme-sub-a", "acme-jti-a")).toEqual({ binding, revocation: { revokedAt: NOW_ISO } });
    expect(await readers.loginState("acme-sub-a", "acme-jti-other")).toEqual({ binding, revocation: null });
    expect(await readers.loginState("acme-sub-none", "acme-jti-a")).toEqual({ binding: null, revocation: null });
    expect(query.mock.calls.map(([, , opts]) => opts.consistent)).toEqual([true, true, true]);
  });

  it("loginState: 2 ページ目にある取り消しの行も見落とさない", async () => {
    const { table } = await signedIn();
    table.seed("users", writeRow(sessionRevocationCodec, { schema_version: 1, incarnation: INC, cognito_sub: "acme-sub-a", session_id: "acme-jti-a", revoked_at: NOW_ISO, expire_at: 1_000_000_000 }));
    const paged: typeof table.db = { ...table.db, query: (name, keyCond, opts) => table.db.query(name, keyCond, { ...opts, limit: 1 }) };
    expect((await createAuthReaders(paged, noCognito, IDPS).loginState("acme-sub-a", "acme-jti-a")).revocation).toEqual({ revokedAt: NOW_ISO });
  });

  it("cognitoIdentity: 属性 identities の IdP の名前を設定で google・github へ当て、sub・メール・検証済みの印を返す", async () => {
    const table = fakeTable();
    expect(await createAuthReaders(table.db, adminOf(cognitoUser()), IDPS).cognitoIdentity("google_acme-sub-a")).toEqual({ cognitoSub: "acme-sub-a", idp: "google", subject: "acme-google-1", email: "ops@example.com", emailVerified: true });
    const github = cognitoUser({ identities: [{ providerName: "github", userId: "42" }], email: null, emailVerified: false });
    expect(await createAuthReaders(table.db, adminOf(github), IDPS).cognitoIdentity("github_42")).toEqual({ cognitoSub: "acme-sub-a", idp: "github", subject: "42", email: null, emailVerified: false });
  });

  it("cognitoIdentity: 利用者が無い・identities が 1 件でない・当たる IdP が無いときは null", async () => {
    const table = fakeTable();
    const idOf = (user: CognitoAdminUser | null) => createAuthReaders(table.db, adminOf(user), IDPS).cognitoIdentity("u");
    expect(await idOf(null)).toBeNull();
    expect(await idOf(cognitoUser({ identities: [] }))).toBeNull();
    expect(await idOf(cognitoUser({ identities: [{ providerName: "Google", userId: "a" }, { providerName: "github", userId: "b" }] }))).toBeNull();
    expect(await idOf(cognitoUser({ identities: [{ providerName: "Other", userId: "a" }] }))).toBeNull();
  });

  it("表にも利用者プールにも届かなければ投げる（authenticate が unavailable にする）", async () => {
    const table = fakeTable();
    table.failReads(new Error("unavailable"));
    await expect(createAuthReaders(table.db, noCognito, IDPS).userOfSubject("s")).rejects.toThrow();
    await expect(createAuthReaders(table.db, noCognito, IDPS).loginState("s", "j")).rejects.toThrow();
    const failing: CognitoAdmin = { ...noCognito, getUser: async () => Promise.reject(new Error("unavailable")) };
    await expect(createAuthReaders(fakeTable().db, failing, IDPS).cognitoIdentity("u")).rejects.toThrow();
  });
});

describe("認証との組み合わせ（条件 4）", () => {
  const SUB = "acme-sub-a";
  const claimsOf = (over: { authTime?: number; sub?: string } = {}) => ({ sub: over.sub ?? SUB, username: "google_acme-sub-a", authTime: over.authTime ?? AUTH_SEC, originJti: "acme-jti-a" });

  function authDeps(table: FakeTable, user: CognitoAdminUser | null, claims: ReturnType<typeof claimsOf>): AuthDeps {
    const admin: CognitoAdmin = { ...noCognito, getUser: async () => user };
    return {
      cognito: async () => ({ ok: true, value: claims }),
      webhookSecret: null,
      readers: { ...createAuthReaders(table.db, admin, IDPS), delegation: async () => null, machine: async () => null, mission: async () => null, connectedSession: async () => null },
      db: table.db,
      seatsOf: async () => [],
      clock,
    };
  }
  const user: CognitoAdminUser = { sub: SUB, identities: [{ providerName: "Google", userId: "acme-google-1" }], email: "ops@example.com", emailVerified: true };
  const request = { endpoint: "user", operation: "sessions.create", token: "aaa.bbb.ccc" } as const;

  it("利用者プールに利用者がある新しい token は、まだ結んでいない人として sessions.create へ渡る", async () => {
    const result = await authenticate(request, authDeps(fakeTable(), user, claimsOf()));
    expect(result).toMatchObject({ ok: true, principal: { kind: "newcomer", login: { cognitoSub: SUB, idp: "google", subject: "acme-google-1", accountLabel: "ops@example.com" } } });
  });

  it("サインインから 5 分を過ぎた token・利用者プールに利用者が無い token・sub が違う token は 401 unauthorized（理由を区別しない）", async () => {
    const stale = await authenticate(request, authDeps(fakeTable(), user, claimsOf({ authTime: NOW / 1000 - 301 })));
    const missing = await authenticate(request, authDeps(fakeTable(), null, claimsOf()));
    const otherSub = await authenticate(request, authDeps(fakeTable(), { ...user, sub: "acme-sub-other" }, claimsOf()));
    for (const result of [stale, missing, otherSub]) expect(result).toEqual({ ok: false, reason: "unauthorized" });
  });

  it("サインアウトしたセッションの token は、結んだ人でも 401 session_ended。sessions.delete だけは取り消しの時刻を返す元になる", async () => {
    const { table } = await signedIn();
    const out = await sessionsDeleteHandler(deps)({}, ctxOf(table, humanOf(USER_ID)));
    expect((await commit(table, out.writes)).ok).toBe(true);
    const deps2 = authDeps(table, user, claimsOf());
    expect(await authenticate({ ...request, operation: "users.get" }, deps2)).toEqual({ ok: false, reason: "session_ended" });
    expect(await authenticate({ ...request, operation: "sessions.delete" }, deps2)).toMatchObject({ ok: true, sessionRevokedAt: NOW_ISO });
  });
});

// ---- 利用者の設定（users.get・users.update）とログインをつなぐ流れ（login_links.create・logins.create） ----

const STALE = { ok: false, status: 409, reason: "version_mismatch" };
const LINK_INVALID = { ok: false, status: 409, reason: "link_invalid" };
const ALREADY_LINKED = { ok: false, status: 409, reason: "already_linked" };
const LINK_ID = "8f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5d";
const UUID_X = "9f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5e";
const UUID_Y = "af1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5f";
const CANDIDATE_AUTH_ISO = new Date((NOW / 1000 - 30) * 1000).toISOString();
const VERIFIER = "acme-verifier-0123456789";
const GITHUB_LOGIN = login({ cognitoSub: "acme-sub-b", username: "github_acme-sub-b", sessionId: "acme-jti-b", idp: "github", subject: "acme-github-1", authTime: NOW / 1000 - 30 });

// 呼ばれた引数を残す差し替えの口。verify は渡した判定を返す
function linkPorts(verdict: LinkVerdict = { ok: true, login: GITHUB_LOGIN, accountLabel: "ops@example.com", emailVerified: true }, exchanged: { ok: true; accessToken: string } | { ok: false } = { ok: true, accessToken: "acme-access" }) {
  const exchange = vi.fn(async (_input: { code: string; codeVerifier: string; redirectUri: string }) => exchanged);
  const verify = vi.fn(async (_token: string, _expected: LinkExpectation) => verdict);
  return { exchange, verify };
}

const cognitoWith = (users: Record<string, CognitoAdminUser | null>): CognitoAdmin => ({ ...noCognito, getUser: async (username) => users[username] ?? null });
const candidateUser = (over: Partial<CognitoAdminUser> = {}): CognitoAdminUser => ({
  sub: "acme-sub-b",
  identities: [{ providerName: "github", userId: "acme-github-1" }],
  email: "ops@example.com",
  emailVerified: true,
  ...over,
});

const outcomeResult = (out: { result: unknown }) => (out.result as { item?: Record<string, unknown> }).item;

// 連携が確定した表の読み: ハンドラーが返した書き込みを確定し、外れた件の結果（conflicts の result）を返す
async function settle(table: FakeTable, out: { writes: readonly TransactItem[]; conflicts?: readonly ({ result: unknown } | { existing: unknown } | undefined)[] }) {
  const outcome = await commit(table, out.writes);
  if (outcome.ok) return { committed: true as const };
  const first = [...outcome.failed].sort((a, b) => a.index - b.index)[0];
  const conflict = first === undefined ? undefined : out.conflicts?.[first.index];
  return { committed: false as const, onConflict: first?.onConflict, result: conflict !== undefined && "result" in conflict ? conflict.result : undefined };
}

const humanCtx = (table: FakeTable, userId: Id<"usr">, over: Partial<HandlerContext> = {}) => ctxOf(table, humanOf(userId), over);
const rowOf = (table: FakeTable, pk: string, sk: string) => usersRows(table).find((r) => r["pk"] === pk && r["sk"] === sk);

describe("usersGetHandler", () => {
  it("Google の会社のドメイン（hosted_domain）は、本人の読み出しにだけ載せ、委任には載せない", async () => {
    const { table, userId } = await signedIn({ hostedDomain: "example.com" });
    const delegation: Principal = { kind: "delegation", userId, delegationId: "dlg_01935b4e7c2a7d108f3e00000000f0b1" as Id<"dlg">, scope: { projectIds: [], operations: "read" }, clientName: "acme" };
    const loginFor = async (who: Principal) => (outcomeResult(await usersGetHandler(deps)({}, ctxOf(table, who)))?.["logins"] as Record<string, unknown>[])[0];
    expect(await loginFor(humanOf(userId))).toMatchObject({ hosted_domain: "example.com" });
    const delegated = await loginFor(delegation);
    expect(delegated).toMatchObject({ account_label: "ops@example.com" });
    expect(delegated).not.toHaveProperty("hosted_domain");
  });

  it("自分の行と、ログインの組・解除の予約を 1 件の結果にして返す。is_current は主体の sub と一致するログインだけ、delete_pending は予約の idp と subject に当たるログインだけ真（条件 31）", async () => {
    const { table, userId } = await signedIn();
    // GitHub を結んだ利用者にする
    const githubLogin = login({ cognitoSub: "acme-sub-b", username: "github_acme-sub-b", idp: "github", subject: "acme-github-1", accountLabel: "gh@example.com" });
    const second = buildFirstSignin(githubLogin, userId, NOW_ISO).filter((w) => w.key.sk !== "USER");
    expect((await commit(table, second.filter((w) => w.key.pk !== `USER#${userId}` || w.key.sk !== "USER"))).ok).toBe(true);
    seedReservation(table, userId, "github", "acme-github-1");

    const out = await usersGetHandler(deps)({}, humanCtx(table, userId));
    expect(out.writes).toEqual([]);
    expect(out.result).toMatchObject({ ok: true, item: { user_id: userId, display_name: "", created_at: NOW_ISO, version: 1 } });
    const logins = (outcomeResult(out)?.["logins"] ?? []) as { idp: string; is_current: boolean; delete_pending: boolean; account_label: string }[];
    const byIdp = Object.fromEntries(logins.map((l) => [l.idp, l]));
    expect(logins).toHaveLength(2);
    expect(byIdp["google"]).toMatchObject({ is_current: true, delete_pending: false, account_label: "ops@example.com" });
    expect(byIdp["github"]).toMatchObject({ is_current: false, delete_pending: true, account_label: "gh@example.com" });
  });

  it("初めてのサインインの後に続く users.get は、sessions.create が返した利用者と、そのログインを返す（条件 1）", async () => {
    for (const over of [{}, { cognitoSub: "acme-sub-g", username: "github_acme-sub-g", idp: "github" as const, subject: "acme-github-1" }]) {
      const { table, userId } = await signedIn(over);
      const out = await usersGetHandler(deps)({}, humanCtx(table, userId));
      expect(out.result).toMatchObject({ ok: true, item: { user_id: userId } });
      const logins = (outcomeResult(out)?.["logins"] ?? []) as { idp: string; subject: string }[];
      expect(logins).toEqual([expect.objectContaining({ idp: over.idp ?? "google", subject: over.subject ?? login().subject })]);
    }
  });

  it("言語と時刻帯の列が無い利用者には、既定の ja と UTC を返す", async () => {
    const { table, userId } = await signedIn();
    const item = outcomeResult(await usersGetHandler(deps)({}, humanCtx(table, userId)));
    expect(item).toMatchObject({ locale: "ja", time_zone: "UTC" });
  });

  it("対話の言語を選んでいない利用者には、フロントの表示の言語を対話の言語として返す（#1208）", async () => {
    const { table, userId } = await signedIn();
    expect(outcomeResult(await usersGetHandler(deps)({}, humanCtx(table, userId)))).toMatchObject({ conversation_language: "ja" });
    const out = await usersUpdateHandler(deps)({ display_name: "", locale: "en", time_zone: "UTC", version: 1 }, humanCtx(table, userId));
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect(outcomeResult(await usersGetHandler(deps)({}, humanCtx(table, userId)))).toMatchObject({ locale: "en", conversation_language: "en" });
    expect(rowOf(table, `USER#${userId}`, "USER")).not.toHaveProperty("conversation_language");
  });
});

describe("usersUpdateHandler", () => {
  const update = (over: Record<string, unknown> = {}) => ({ display_name: "ops", locale: "en", time_zone: "Asia/Tokyo", version: 1, ...over });

  it("呼び名・言語・時刻帯を、読んだ version を条件に置き換え、version が 1 上がる。users.get が新しい値を返す（条件 22）", async () => {
    const { table, userId } = await signedIn();
    const out = await usersUpdateHandler(deps)(update(), humanCtx(table, userId));
    expect(out.result).toEqual({ ok: true, item: { version: 2 } });
    expect((await commit(table, out.writes)).ok).toBe(true);
    const item = outcomeResult(await usersGetHandler(deps)({}, humanCtx(table, userId)));
    expect(item).toMatchObject({ display_name: "ops", locale: "en", time_zone: "Asia/Tokyo", version: 2 });
  });

  it("対話の言語を、フロントの表示の言語とは別に保存し、渡さない更新では変えない（#1208）", async () => {
    const { table, userId } = await signedIn();
    const chosen = await usersUpdateHandler(deps)(update({ locale: "ja", conversation_language: "ko" }), humanCtx(table, userId));
    expect((await commit(table, chosen.writes)).ok).toBe(true);
    expect(outcomeResult(await usersGetHandler(deps)({}, humanCtx(table, userId)))).toMatchObject({ locale: "ja", conversation_language: "ko", version: 2 });
    const kept = await usersUpdateHandler(deps)(update({ version: 2 }), humanCtx(table, userId));
    expect((await commit(table, kept.writes)).ok).toBe(true);
    expect(outcomeResult(await usersGetHandler(deps)({}, humanCtx(table, userId)))).toMatchObject({ locale: "en", conversation_language: "ko", version: 3 });
  });

  it("設定の更新は、利用者の行のデータの形の番号とリリースチャンネルを消さない（#3146）", async () => {
    const { table, userId } = await signedIn();
    table.seed("users", { ...rowOf(table, `USER#${userId}`, "USER"), pk: `USER#${userId}`, sk: "USER", data_form: 5, release_channel: "dev" });
    const updated = await usersUpdateHandler(deps)(update(), humanCtx(table, userId));
    expect((await commit(table, updated.writes)).ok).toBe(true);
    expect(rowOf(table, `USER#${userId}`, "USER")).toMatchObject({ version: 2, data_form: 5, release_channel: "dev" });
  });

  it("配色テーマを選んでいない利用者には standard を返し、選んだテーマを保存し、渡さない更新では変えない（#1586）", async () => {
    const { table, userId } = await signedIn();
    expect(outcomeResult(await usersGetHandler(deps)({}, humanCtx(table, userId)))).toMatchObject({ color_theme: "standard" });
    expect(rowOf(table, `USER#${userId}`, "USER")).not.toHaveProperty("color_theme");
    const chosen = await usersUpdateHandler(deps)(update({ color_theme: "monokai" }), humanCtx(table, userId));
    expect((await commit(table, chosen.writes)).ok).toBe(true);
    expect(outcomeResult(await usersGetHandler(deps)({}, humanCtx(table, userId)))).toMatchObject({ color_theme: "monokai", version: 2 });
    const kept = await usersUpdateHandler(deps)(update({ version: 2 }), humanCtx(table, userId));
    expect((await commit(table, kept.writes)).ok).toBe(true);
    expect(outcomeResult(await usersGetHandler(deps)({}, humanCtx(table, userId)))).toMatchObject({ color_theme: "monokai", version: 3 });
  });

  describe("進め方（guide_mode。#1706、beginner-mode.md の「選び方と切り替え」「フィーチャートグル」）", () => {
    const flagged = (on: boolean): UserModuleDeps => ({ ...deps, beginnerModeOn: async () => on });

    it("選んでいない利用者には standard を返し、行へは書かない", async () => {
      const { table, userId } = await signedIn();
      expect(outcomeResult(await usersGetHandler(flagged(true))({}, humanCtx(table, userId)))).toMatchObject({ guide_mode: "standard", guide_mode_chosen: false });
      expect(rowOf(table, `USER#${userId}`, "USER")).not.toHaveProperty("guide_mode");
    });

    it("トグルが On なら beginner を保存して返し、渡さない更新では変えない。standard へ選び直せる", async () => {
      const { table, userId } = await signedIn();
      const on = flagged(true);
      const chosen = await usersUpdateHandler(on)(update({ guide_mode: "beginner" }), humanCtx(table, userId));
      // 選んだことを、機能の使われ方に数える
      expect(chosen).toMatchObject({ auditFeature: "guide.beginner_mode" });
      expect((await commit(table, chosen.writes)).ok).toBe(true);
      expect(outcomeResult(await usersGetHandler(on)({}, humanCtx(table, userId)))).toMatchObject({ guide_mode: "beginner", version: 2 });
      const kept = await usersUpdateHandler(on)(update({ version: 2 }), humanCtx(table, userId));
      expect(kept).not.toHaveProperty("auditFeature");
      expect((await commit(table, kept.writes)).ok).toBe(true);
      expect(outcomeResult(await usersGetHandler(on)({}, humanCtx(table, userId)))).toMatchObject({ guide_mode: "beginner", version: 3 });
      const back = await usersUpdateHandler(on)(update({ guide_mode: "standard", version: 3 }), humanCtx(table, userId));
      expect((await commit(table, back.writes)).ok).toBe(true);
      expect(outcomeResult(await usersGetHandler(on)({}, humanCtx(table, userId)))).toMatchObject({ guide_mode: "standard", guide_mode_chosen: true, version: 4 });
    });

    it("進め方が変わった更新だけ、確定の後に持ち主のマシンへ知らせる（#1709）", async () => {
      const { table, userId } = await signedIn();
      const woken: string[] = [];
      const waking: UserModuleDeps = { ...flagged(true), wakeOwner: async (_db, owner) => void woken.push(owner) };
      const save = async (over: Record<string, unknown>): Promise<void> => {
        const { writes, afterCommit } = await usersUpdateHandler(waking)(update(over), humanCtx(table, userId));
        expect((await commit(table, writes)).ok).toBe(true);
        await afterCommit?.();
      };
      await save({ guide_mode: "standard" });
      await save({ version: 2 });
      expect(woken).toEqual([]);
      await save({ guide_mode: "beginner", version: 3 });
      await save({ guide_mode: "beginner", version: 4 });
      await save({ guide_mode: "standard", version: 5 });
      expect(woken).toEqual([userId, userId]);
    });

    it("nd ランタイムへ渡す値は、トグルと合わせた結果にする。選んでいない人と、行の無い人は standard（#1709）", async () => {
      const { table, userId } = await signedIn();
      expect(await guideModeOfUser(table.db, userId, true)).toBe("standard");
      const chosen = await usersUpdateHandler(flagged(true))(update({ guide_mode: "beginner" }), humanCtx(table, userId));
      expect((await commit(table, chosen.writes)).ok).toBe(true);
      expect(await guideModeOfUser(table.db, userId, true)).toBe("beginner");
      expect(await guideModeOfUser(table.db, userId, false)).toBe("standard");
      expect(await guideModeOfUser(table.db, "usr_01890a5d-ac96-774b-bcce-0000000000ff", true)).toBe("standard");
    });

    it("トグルが Off なら、残っている beginner を standard として返し、値は消さない。On に戻すと続きから beginner", async () => {
      const { table, userId } = await signedIn();
      const chosen = await usersUpdateHandler(flagged(true))(update({ guide_mode: "beginner" }), humanCtx(table, userId));
      expect((await commit(table, chosen.writes)).ok).toBe(true);
      expect(outcomeResult(await usersGetHandler(flagged(false))({}, humanCtx(table, userId)))).toMatchObject({ guide_mode: "standard" });
      // トグルを評価する口が無い配線も Off として扱う
      expect(outcomeResult(await usersGetHandler(deps)({}, humanCtx(table, userId)))).toMatchObject({ guide_mode: "standard" });
      expect(rowOf(table, `USER#${userId}`, "USER")).toMatchObject({ guide_mode: "beginner" });
      expect(outcomeResult(await usersGetHandler(flagged(true))({}, humanCtx(table, userId)))).toMatchObject({ guide_mode: "beginner" });
    });

    it("トグルが Off の人が guide_mode を渡すと 404 feature_disabled で何も書かない。渡さなければほかの欄を保存できる", async () => {
      const { table, userId } = await signedIn();
      const refused = await usersUpdateHandler(flagged(false))(update({ guide_mode: "beginner" }), humanCtx(table, userId));
      expect(refused).toEqual({ result: { ok: false, status: 404, reason: "feature_disabled" }, writes: [] });
      const saved = await usersUpdateHandler(flagged(false))(update(), humanCtx(table, userId));
      expect((await commit(table, saved.writes)).ok).toBe(true);
      expect(rowOf(table, `USER#${userId}`, "USER")).not.toHaveProperty("guide_mode");
    });
  });

  it("0 字の呼び名は未設定として保存できる（条件 23）", async () => {
    const { table, userId } = await signedIn();
    const out = await usersUpdateHandler(deps)(update({ display_name: "" }), humanCtx(table, userId));
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect(rowOf(table, `USER#${userId}`, "USER")).toMatchObject({ display_name: "" });
  });

  it("古い version は 409 version_mismatch で何も書かない（条件 22）", async () => {
    const { table, userId } = await signedIn();
    const out = await usersUpdateHandler(deps)(update({ version: 7 }), humanCtx(table, userId));
    expect(out.result).toEqual(STALE);
    expect(out.writes).toEqual([]);
  });

  it("読んだ後に別の更新が先に確定したら、確定の条件が外れて version_mismatch になり、先の更新が残る", async () => {
    const { table, userId } = await signedIn();
    const first = await usersUpdateHandler(deps)(update({ display_name: "first" }), humanCtx(table, userId));
    const second = await usersUpdateHandler(deps)(update({ display_name: "second" }), humanCtx(table, userId));
    expect((await commit(table, first.writes)).ok).toBe(true);
    const lost = await settle(table, second);
    expect(lost).toMatchObject({ committed: false, onConflict: "version_mismatch" });
    expect(rowOf(table, `USER#${userId}`, "USER")).toMatchObject({ display_name: "first", version: 2 });
  });

  it("IANA の時刻帯の名前でない値は 400 item_invalid で何も書かない（条件 23）", async () => {
    const { table, userId } = await signedIn();
    const out = await usersUpdateHandler(deps)(update({ time_zone: "Mars/Olympus_Mons" }), humanCtx(table, userId));
    expect(out.result).toMatchObject({ ok: false, status: 400, reason: "item_invalid" });
    expect(out.writes).toEqual([]);
  });
});

describe("loginLinksCreateHandler", () => {
  it("連携を有効にしていない IdP は 409 link_invalid で何も書かない", async () => {
    const { table, userId } = await signedIn();
    const only = { ...deps, config: { ...CONFIG, enabledIdps: ["google"] as const } };
    const out = await loginLinksCreateHandler(only)({ idp: "github", idempotency_key: UUID_X }, humanCtx(table, userId));
    expect(out.result).toEqual(LINK_INVALID);
    expect(out.writes).toEqual([]);
  });

  it("open の流れの行を書き、PKCE と選んだ IdP を持つ認可の URL と流れの ID を返す（条件 9）", async () => {
    const { table, userId } = await signedIn();
    const out = await loginLinksCreateHandler({ ...deps, config: { ...CONFIG, loginPrompts: PROMPTS } })({ idp: "github", idempotency_key: UUID_X }, humanCtx(table, userId));
    const item = outcomeResult(out) as { link_id: string; authorization_url: string };
    expect((await commit(table, out.writes)).ok).toBe(true);
    const row = rowOf(table, `USER#${userId}`, `LINK#${item.link_id}`);
    expect(row).toMatchObject({
      link_id: item.link_id,
      state: "open",
      created_at: NOW_ISO,
      user_id: userId,
      session_sub: "acme-sub-a",
      session_id: "acme-jti-a",
      session_bound_auth_time: AUTH_ISO,
      idp: "github",
      expires_at: new Date(NOW + LOGIN_LINK_TTL_MS).toISOString(),
    });
    const verifier = String(row?.["code_verifier"]);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const url = new URL(item.authorization_url);
    expect(`${url.origin}${url.pathname}`).toBe("https://login.example.com/oauth2/authorize");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "acme-client",
      redirect_uri: "https://app.example.com/me/logins/return",
      scope: "openid",
      state: item.link_id,
      code_challenge: challenge,
      code_challenge_method: "S256",
      identity_provider: "github",
      prompt: "login",
    });
    expect(JSON.stringify(out.result)).not.toContain(verifier);
  });

  it("prompt は選んだ IdP の設定の値を付ける（Google は select_account、GitHub は login）", async () => {
    const { table, userId } = await signedIn();
    const withPrompts = { ...deps, config: { ...CONFIG, loginPrompts: PROMPTS } };
    const promptOf = async (idp: "google" | "github", key: string) => {
      const out = await loginLinksCreateHandler(withPrompts)({ idp, idempotency_key: key }, humanCtx(table, userId));
      return new URL((outcomeResult(out) as { authorization_url: string }).authorization_url).searchParams.get("prompt");
    };
    expect(await promptOf("google", UUID_X)).toBe("select_account");
    expect(await promptOf("github", UUID_X)).toBe("login");
  });

  it("prompt の設定が無ければ URL に prompt を付けない", async () => {
    const { table, userId } = await signedIn();
    const out = await loginLinksCreateHandler(deps)({ idp: "google", idempotency_key: UUID_X }, humanCtx(table, userId));
    const url = new URL((outcomeResult(out) as { authorization_url: string }).authorization_url);
    expect(url.searchParams.has("prompt")).toBe(false);
    expect(url.searchParams.get("identity_provider")).toBe("Google");
  });
});

// 流れの行を直に置く（login_links.create の結果と同じ形）
function seedLink(table: FakeTable, userId: Id<"usr">, over: Record<string, unknown> = {}): void {
  table.seed(
    "users",
    writeRow(loginLinkCodec, {
      schema_version: 1,
      version: 1,
      incarnation: INC,
      link_id: LINK_ID,
      state: "open",
      created_at: new Date(NOW - 60_000).toISOString(),
      user_id: userId,
      session_sub: "acme-sub-a",
      session_id: "acme-jti-a",
      session_bound_auth_time: AUTH_ISO,
      idp: "github",
      code_verifier: VERIFIER,
      expires_at: new Date(NOW + 60_000).toISOString(),
      expire_at: Math.floor((NOW + 60_000) / 1000),
      ...over,
    } as never),
  );
}

const verifiedOver = (over: Record<string, unknown> = {}) => ({
  state: "verified",
  code_verifier: undefined,
  exchange_idempotency_key: UUID_X,
  exchange_fingerprint: "0".repeat(64),
  candidate_sub: "acme-sub-b",
  candidate_username: "github_acme-sub-b",
  candidate_idp: "github",
  candidate_subject: "acme-github-1",
  candidate_auth_time: CANDIDATE_AUTH_ISO,
  account_label: "ops@example.com",
  ...over,
});

const exchangeItem = { state: LINK_ID, code: "acme-code", idempotency_key: UUID_X };
const confirmItem = { state: LINK_ID, confirm: true, idempotency_key: UUID_Y };

describe("loginsCreateHandler の交換", () => {
  it("open の流れを、code_verifier と戻り先で交換して照合し、verified への書き換え 1 件を返す。結果は確認待ち（linked: false）（条件 10）", async () => {
    const { table, userId } = await signedIn();
    seedLink(table, userId);
    const link = linkPorts();
    const out = await loginsCreateHandler({ ...deps, link })(exchangeItem, humanCtx(table, userId));
    expect(link.exchange).toHaveBeenCalledWith({ code: "acme-code", codeVerifier: VERIFIER, redirectUri: "https://app.example.com/me/logins/return" });
    expect(link.verify).toHaveBeenCalledWith("acme-access", { idp: "github", startedAt: Math.floor((NOW - 60_000) / 1000) });
    expect(out.result).toEqual({ ok: true, item: { idp: "github", account_label: "ops@example.com", linked: false } });
    expect(out.writes).toHaveLength(1);
    expect((await commit(table, out.writes)).ok).toBe(true);
    const row = rowOf(table, `USER#${userId}`, `LINK#${LINK_ID}`);
    expect(row).toMatchObject({
      state: "verified",
      version: 2,
      exchange_idempotency_key: UUID_X,
      exchange_fingerprint: await itemFingerprintOf(exchangeItem),
      candidate_sub: "acme-sub-b",
      candidate_username: "github_acme-sub-b",
      candidate_idp: "github",
      candidate_subject: "acme-github-1",
      candidate_auth_time: CANDIDATE_AUTH_ISO,
      account_label: "ops@example.com",
    });
    expect(Object.hasOwn(row ?? {}, "code_verifier")).toBe(false);
    // 交換ではまだ結ばない
    expect(rowOf(table, "LOGIN#github#acme-github-1", "LOGIN")).toBeUndefined();
  });

  it.each([
    ["already_linked", ALREADY_LINKED],
    ["account_unidentifiable", { ok: false, status: 409, reason: "account_unidentifiable" }],
    ["link_invalid", LINK_INVALID],
  ] as const)("照合が %s なら、書き換えずにアイテムの 409 %s にする（条件 11・13）", async (reason, expected) => {
    const { table, userId } = await signedIn();
    seedLink(table, userId);
    const out = await loginsCreateHandler({ ...deps, link: linkPorts({ ok: false, reason }) })(exchangeItem, humanCtx(table, userId));
    expect(out.result).toEqual(expected);
    expect(out.writes).toEqual([]);
  });

  it("照合が unavailable なら投げる（要求全体の 503）", async () => {
    const { table, userId } = await signedIn();
    seedLink(table, userId);
    await expect(loginsCreateHandler({ ...deps, link: linkPorts({ ok: false, reason: "unavailable" }) })(exchangeItem, humanCtx(table, userId))).rejects.toThrow();
  });

  it("トークンの端点が認可コードを拒んだら 409 link_invalid（照合へ進まない）。端点に届かなければ投げる", async () => {
    const { table, userId } = await signedIn();
    seedLink(table, userId);
    const rejected = linkPorts(undefined, { ok: false });
    const out = await loginsCreateHandler({ ...deps, link: rejected })(exchangeItem, humanCtx(table, userId));
    expect(out.result).toEqual(LINK_INVALID);
    expect(out.writes).toEqual([]);
    expect(rejected.verify).not.toHaveBeenCalled();
    const unreachable = { exchange: async () => Promise.reject(new Error("network")), verify: linkPorts().verify };
    await expect(loginsCreateHandler({ ...deps, link: unreachable })(exchangeItem, humanCtx(table, userId))).rejects.toThrow();
  });

  it("流れの行が無い・別のセッションの流れ・期限切れは 409 link_invalid で、交換を呼ばない（条件 12）", async () => {
    const cases: [string, Record<string, unknown> | null, Partial<{ sessionId: string }>][] = [
      ["行が無い", null, {}],
      ["別のセッション", {}, { sessionId: "acme-jti-other" }],
      ["session_sub が違う", { session_sub: "acme-sub-z" }, {}],
      ["開始元の bound_auth_time が違う", { session_bound_auth_time: "2026-01-01T00:00:00.000Z" }, {}],
      ["期限切れ（expires_at と同じ時刻）", { expires_at: NOW_ISO }, {}],
    ];
    for (const [name, over, principalOver] of cases) {
      const { table, userId } = await signedIn();
      if (over !== null) seedLink(table, userId, over);
      const link = linkPorts();
      const out = await loginsCreateHandler({ ...deps, link })(exchangeItem, ctxOf(table, humanOf(userId, principalOver)));
      expect(out.result, name).toEqual(LINK_INVALID);
      expect(out.writes, name).toEqual([]);
      expect(link.exchange, name).not.toHaveBeenCalled();
    }
  });

  it("期限の 1 ミリ秒前は受ける（境）", async () => {
    const { table, userId } = await signedIn();
    seedLink(table, userId, { expires_at: new Date(NOW + 1).toISOString() });
    const out = await loginsCreateHandler({ ...deps, link: linkPorts() })(exchangeItem, humanCtx(table, userId));
    expect(out.result).toMatchObject({ ok: true });
  });

  it("verified の行への同じ冪等キー・同じ中身の送り直しは、行に残した確認待ちを返し、交換も書き込みもしない", async () => {
    const { table, userId } = await signedIn();
    seedLink(table, userId, verifiedOver({ exchange_fingerprint: await itemFingerprintOf(exchangeItem) }));
    const link = linkPorts();
    const out = await loginsCreateHandler({ ...deps, link })(exchangeItem, humanCtx(table, userId));
    expect(out.result).toEqual({ ok: true, item: { idp: "github", account_label: "ops@example.com", linked: false } });
    expect(out.writes).toEqual([]);
    expect(link.exchange).not.toHaveBeenCalled();
  });

  it("同じ冪等キーで中身（code）が違えば 422 idempotency_key_reused、冪等キーが違えば 409 link_invalid", async () => {
    const { table, userId } = await signedIn();
    seedLink(table, userId, verifiedOver({ exchange_fingerprint: await itemFingerprintOf(exchangeItem) }));
    const other = await loginsCreateHandler({ ...deps, link: linkPorts() })({ ...exchangeItem, code: "acme-other" }, humanCtx(table, userId));
    expect(other.result).toMatchObject({ ok: false, status: 422, reason: "idempotency_key_reused" });
    const differentKey = await loginsCreateHandler({ ...deps, link: linkPorts() })({ ...exchangeItem, idempotency_key: UUID_Y }, humanCtx(table, userId));
    expect(differentKey.result).toEqual(LINK_INVALID);
  });
});

describe("loginsCreateHandler の確定", () => {
  const ready = async () => {
    const { table, userId } = await signedIn();
    seedLink(table, userId, verifiedOver());
    return { table, userId, cognito: cognitoWith({ "github_acme-sub-b": candidateUser() }) };
  };
  const confirm = (table: FakeTable, userId: Id<"usr">, cognito: CognitoAdmin, item: Record<string, unknown> = confirmItem) =>
    loginsCreateHandler({ ...deps, cognito })(item, humanCtx(table, userId));

  it("verified の流れを確定すると、ログインの組・一意の行・対応の行を書き、login_count が 1 増え、流れの行が used になる（条件 10・11）", async () => {
    const { table, userId, cognito } = await ready();
    const out = await confirm(table, userId, cognito);
    expect(out.result).toEqual({ ok: true, item: { idp: "github", account_label: "ops@example.com", linked: true } });
    expect(out.writes).toHaveLength(5);
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect(rowOf(table, `USER#${userId}`, "LOGIN#github#acme-github-1")).toMatchObject({
      user_id: userId,
      idp: "github",
      subject: "acme-github-1",
      cognito_sub: "acme-sub-b",
      bound_auth_time: CANDIDATE_AUTH_ISO,
      linked_at: NOW_ISO,
      account_label: "ops@example.com",
      email_verified: true,
    });
    expect(rowOf(table, "LOGIN#github#acme-github-1", "LOGIN")).toMatchObject({ user_id: userId, cognito_sub: "acme-sub-b", bound_auth_time: CANDIDATE_AUTH_ISO });
    expect(rowOf(table, "COGNITO#acme-sub-b", "COGNITO")).toMatchObject({ cognito_username: "github_acme-sub-b", idp: "github", subject: "acme-github-1", user_id: userId, bound_auth_time: CANDIDATE_AUTH_ISO });
    expect(rowOf(table, `USER#${userId}`, "USER")).toMatchObject({ login_count: 2, version: 2 });
    const used = rowOf(table, `USER#${userId}`, `LINK#${LINK_ID}`);
    expect(used).toMatchObject({ state: "used", used_idempotency_key: UUID_Y, linked_idp: "github", linked_subject: "acme-github-1", exchange_idempotency_key: UUID_X, account_label: "ops@example.com" });
    for (const gone of ["candidate_sub", "candidate_username", "candidate_idp", "candidate_subject", "candidate_auth_time", "code_verifier"]) expect(Object.hasOwn(used ?? {}, gone)).toBe(false);
  });

  it("メールを検証済みとして返さなかったアカウントは email_verified: false で書く", async () => {
    const { table, userId } = await signedIn();
    seedLink(table, userId, verifiedOver());
    const out = await confirm(table, userId, cognitoWith({ "github_acme-sub-b": candidateUser({ emailVerified: false }) }));
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect(rowOf(table, `USER#${userId}`, "LOGIN#github#acme-github-1")).toMatchObject({ email_verified: false });
  });

  it("IdP のアカウントが別の利用者に結ばれていれば 409 already_linked で、一意の行は 1 件のまま何も書かれない（条件 12・13）", async () => {
    const { table, userId, cognito } = await ready();
    // 別の利用者が先に同じ GitHub アカウントを結んでいる
    const other = "usr_01890a5d-ac96-774b-bcce-000000000002" as Id<"usr">;
    const theirs = login({ cognitoSub: "acme-sub-c", username: "github_acme-sub-c", idp: "github", subject: "acme-github-1", sessionId: "acme-jti-c" });
    expect((await commit(table, buildFirstSignin(theirs, other, NOW_ISO))).ok).toBe(true);
    const before = usersRows(table).filter((r) => r["pk"] !== `USER#${userId}`);

    const out = await confirm(table, userId, cognito);
    const settled = await settle(table, out);
    expect(settled).toMatchObject({ committed: false, result: ALREADY_LINKED });
    const uniques = usersRows(table).filter((r) => r["pk"] === "LOGIN#github#acme-github-1" && r["sk"] === "LOGIN");
    expect(uniques).toHaveLength(1);
    expect(uniques[0]).toMatchObject({ user_id: other, cognito_sub: "acme-sub-c" });
    expect(usersRows(table).filter((r) => r["pk"] !== `USER#${userId}`)).toEqual(before);
    expect(rowOf(table, `USER#${userId}`, `LINK#${LINK_ID}`)).toMatchObject({ state: "verified" });
    expect(rowOf(table, `USER#${userId}`, "USER")).toMatchObject({ login_count: 1 });
  });

  it("対応の行が既にある主体は 409 link_invalid（流れの行は verified のまま）", async () => {
    const { table, userId, cognito } = await ready();
    table.seed("users", { pk: "COGNITO#acme-sub-b", sk: "COGNITO", schema_version: 1, version: 1, incarnation: INC, cognito_sub: "acme-sub-b", cognito_username: "x", idp: "github", subject: "acme-github-9", user_id: userId, bound_auth_time: AUTH_ISO });
    const settled = await settle(table, await confirm(table, userId, cognito));
    expect(settled).toMatchObject({ committed: false, result: LINK_INVALID });
  });

  it("読んだ後に呼び名の更新が先に確定すると、利用者の行の件だけが外れて組み直しになる（条件 46 の login_count の取りこぼしが無い）", async () => {
    const { table, userId, cognito } = await ready();
    const out = await confirm(table, userId, cognito);
    const rename = await usersUpdateHandler(deps)({ display_name: "ops", locale: "ja", time_zone: "UTC", version: 1 }, humanCtx(table, userId));
    expect((await commit(table, rename.writes)).ok).toBe(true);
    const settled = await settle(table, out);
    expect(settled).toMatchObject({ committed: false, onConflict: "rebuild" });
    expect(rowOf(table, `USER#${userId}`, `LINK#${LINK_ID}`)).toMatchObject({ state: "verified" });
    // 呼び直すと、読み直した行へ足せる
    const again = await confirm(table, userId, cognito);
    expect((await commit(table, again.writes)).ok).toBe(true);
    expect(rowOf(table, `USER#${userId}`, "USER")).toMatchObject({ login_count: 2, display_name: "ops" });
  });

  it("確定した流れの同じ冪等キーの送り直しは、結んだログインで初回と同じ成功を返し、何も書かない。別の冪等キーは 409 link_invalid", async () => {
    const { table, userId, cognito } = await ready();
    expect((await commit(table, (await confirm(table, userId, cognito)).writes)).ok).toBe(true);
    const again = await confirm(table, userId, noCognito);
    expect(again.result).toEqual({ ok: true, item: { idp: "github", account_label: "ops@example.com", linked: true } });
    expect(again.writes).toEqual([]);
    expect((await confirm(table, userId, noCognito, { ...confirmItem, idempotency_key: UUID_X })).result).toEqual(LINK_INVALID);
  });

  it("交換の前（open）と、期限を過ぎた verified は 409 link_invalid", async () => {
    const open = await signedIn();
    seedLink(open.table, open.userId);
    expect((await confirm(open.table, open.userId, cognitoWith({}))).result).toEqual(LINK_INVALID);
    const expired = await signedIn();
    seedLink(expired.table, expired.userId, verifiedOver({ expires_at: NOW_ISO }));
    const out = await confirm(expired.table, expired.userId, cognitoWith({ "github_acme-sub-b": candidateUser() }));
    expect(out.result).toEqual(LINK_INVALID);
    expect(out.writes).toEqual([]);
  });

  it("交換の後に候補の Cognito の利用者が消された（無い・別の sub）なら 409 link_invalid で書き込みを返さない", async () => {
    const gone: Record<string, CognitoAdminUser | null>[] = [{}, { "github_acme-sub-b": candidateUser({ sub: "acme-sub-new" }) }];
    for (const users of gone) {
      const { table, userId } = await signedIn();
      seedLink(table, userId, verifiedOver());
      const out = await confirm(table, userId, cognitoWith(users));
      expect(out.result).toEqual(LINK_INVALID);
      expect(out.writes).toEqual([]);
    }
  });

  it("別のセッションからの確定は 409 link_invalid（開始元と同じセッションに限る）", async () => {
    const { table, userId, cognito } = await ready();
    const out = await loginsCreateHandler({ ...deps, cognito })(confirmItem, ctxOf(table, humanOf(userId, { sessionId: "acme-jti-other" })));
    expect(out.result).toEqual(LINK_INVALID);
    expect(out.writes).toEqual([]);
  });
});

describe("つなぐ流れの全体（条件 9・13・50）", () => {
  it("確定を送るまでは結ばれず、確定すると users.get の logins が 2 件になる。確定の送り直しでログインは増えない。日時は UTC（末尾 Z）", async () => {
    const { table, userId } = await signedIn();
    const cognito = cognitoWith({ "github_acme-sub-b": candidateUser() });
    const started = await loginLinksCreateHandler({ ...deps, cognito })({ idp: "github", idempotency_key: UUID_X }, humanCtx(table, userId));
    expect((await commit(table, started.writes)).ok).toBe(true);
    const linkId = (outcomeResult(started) as { link_id: string }).link_id;
    const logins = async () => (outcomeResult(await usersGetHandler(deps)({}, humanCtx(table, userId)))?.["logins"] ?? []) as unknown[];

    const exchange = await loginsCreateHandler({ ...deps, cognito, link: linkPorts() })({ state: linkId, code: "acme-code", idempotency_key: UUID_X }, humanCtx(table, userId));
    expect((await commit(table, exchange.writes)).ok).toBe(true);
    expect(await logins()).toHaveLength(1);

    const confirm = () => loginsCreateHandler({ ...deps, cognito })({ state: linkId, confirm: true, idempotency_key: UUID_Y }, humanCtx(table, userId));
    const first = await confirm();
    expect((await commit(table, first.writes)).ok).toBe(true);
    expect(await logins()).toHaveLength(2);
    const again = await confirm();
    expect(again.result).toEqual(first.result);
    expect(again.writes).toEqual([]);
    expect(await logins()).toHaveLength(2);
    const self = outcomeResult(await usersGetHandler(deps)({}, humanCtx(table, userId))) as { created_at: string; logins: { bound_auth_time: string }[] };
    for (const at of [self.created_at, ...self.logins.map((l) => l.bound_auth_time)]) expect(at).toMatch(/Z$/);
  });
});

describe("buildLink", () => {
  it("流れの行の used への書き換え・ログインの組・一意の行・対応の行・利用者の行の 5 件を、この順に組む", async () => {
    const { table, userId } = await signedIn();
    seedLink(table, userId, verifiedOver());
    const read = async <L>(codec: Parameters<typeof readRow>[0], pk: string, sk: string): Promise<Loaded<L>> => {
      const raw = (await table.db.get("users", { pk, sk }, true)) as Record<string, unknown>;
      const parsed = readRow(codec, raw);
      if (!parsed.ok) throw new Error("読めない");
      return { row: parsed.row as L, raw, stored: parsed.stored };
    };
    const link = await read<never>(loginLinkCodec as never, `USER#${userId}`, `LINK#${LINK_ID}`);
    const user = await read<never>(userCodec as never, `USER#${userId}`, "USER");
    const writes = buildLink(link, user, NOW_ISO, { idempotencyKey: UUID_Y, emailVerified: true });
    expect(writes.map((w) => `${w.op}:${w.key.pk}|${w.key.sk}`)).toEqual([
      `put:USER#${userId}|LINK#${LINK_ID}`,
      `put:USER#${userId}|LOGIN#github#acme-github-1`,
      "put:LOGIN#github#acme-github-1|LOGIN",
      "put:COGNITO#acme-sub-b|COGNITO",
      `put:USER#${userId}|USER`,
    ]);
    expect(writes.map((w) => w.onConflict)).toEqual(["state_mismatch", "state_mismatch", "state_mismatch", "state_mismatch", "rebuild"]);
  });
});

// ログインの連携の解除（予約・確定・判定・Cognito の 3 回の呼び出し）。条件 15・16・68
describe("連携の解除の組み立てと判定", () => {
  const GH = { idp: "github", subject: "acme-github-1", cognitoSub: "acme-sub-g", username: "github_acme-sub-g", authTime: AUTH_SEC + 10 } as const;
  const GH_ISO = new Date(GH.authTime * 1000).toISOString();
  const ATTEMPT = "8f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5d";
  const OTHER_ATTEMPT = "9f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5e";
  const LEASE_KEY = UUID_A;
  const OTHER_KEY = UUID_B;
  const deleteKey = (userId: Id<"usr">) => ({ pk: `USER#${userId}`, sk: "LOGIN_DELETE" });
  const userKeyOf = (userId: Id<"usr">) => ({ pk: `USER#${userId}`, sk: "USER" });
  const ghLoginKey = (userId: Id<"usr">) => ({ pk: `USER#${userId}`, sk: `LOGIN#github#${GH.subject}` });
  const ghSubjectKey = { pk: `LOGIN#github#${GH.subject}`, sk: "LOGIN" };
  const run = (over: Partial<{ attemptId: string; leaseKey: string; nowMs: number }> = {}) => ({ attemptId: ATTEMPT, leaseKey: LEASE_KEY, nowMs: NOW, ...over });

  // Google と GitHub の 2 つのログインを持つ利用者（loginCount を 1 にすると、行は 2 つのまま login_count だけ 1 にする）
  async function twoLogins(loginCount = 2): Promise<{ table: FakeTable; userId: Id<"usr"> }> {
    const { table, userId } = await signedIn();
    const second = buildFirstSignin(login({ ...GH }), userId, NOW_ISO).slice(1);
    expect((await commit(table, second)).ok).toBe(true);
    patch(table, userKeyOf(userId), { login_count: loginCount });
    return { table, userId };
  }

  // 行の列を、version を変えずに書き換える（読んだ後に別の書き手が変えたことの模擬は version も上げる）
  function patch(table: FakeTable, key: { pk: string; sk: string }, over: Record<string, unknown>): void {
    const row = table.row("users", key);
    if (row === undefined) throw new Error("行が無い");
    table.seed("users", { ...row, ...over });
  }

  function seedLease(table: FakeTable, userId: Id<"usr">, over: Partial<LoginDeleteRow> = {}): void {
    table.seed(
      "users",
      writeRow(loginDeleteCodec, {
        schema_version: 1,
        version: 1,
        incarnation: INC,
        user_id: userId,
        idp: "github",
        subject: GH.subject,
        cognito_sub: GH.cognitoSub,
        reserved_at: new Date(NOW - 600_000).toISOString(),
        attempt_id: OTHER_ATTEMPT,
        lease_key: OTHER_KEY,
        lease_until: new Date(NOW + 60_000).toISOString(),
        ...over,
      }),
    );
  }

  async function readUnlink(table: FakeTable, userId: Id<"usr">): Promise<UnlinkRead> {
    const user = await load(table.db, userCodec, userKeyOf(userId));
    const ghLogin = await load(table.db, loginCodec, ghLoginKey(userId));
    if (user === null || ghLogin === null) throw new Error("行が無い");
    return {
      user,
      login: ghLogin,
      binding: await load(table.db, cognitoSubjectCodec, bindingKey(ghLogin.row.cognito_sub)),
      reservation: await load(table.db, loginDeleteCodec, deleteKey(userId)),
    };
  }

  const failedIndexes = (outcome: Awaited<ReturnType<typeof commit>>) => (outcome.ok ? [] : outcome.failed.map((f) => f.index));
  const item = (over: Partial<{ boundAuthTime: string; idempotencyKey: string }> = {}) => ({ boundAuthTime: GH_ISO, idempotencyKey: LEASE_KEY, ...over });

  describe("buildReservation", () => {
    it("take: 予約の行・login_count・ログインの組・対応の行の 4 件をこの順に組み、確定すると予約の行ができる", async () => {
      const { table, userId } = await twoLogins();
      const writes = buildReservation("take", await readUnlink(table, userId), run());
      expect(writes.map((w) => `${w.op}:${w.key.pk}|${w.key.sk}`)).toEqual([
        `put:USER#${userId}|LOGIN_DELETE`,
        `check:USER#${userId}|USER`,
        `check:USER#${userId}|LOGIN#github#${GH.subject}`,
        `check:COGNITO#${GH.cognitoSub}|COGNITO`,
      ]);
      expect((await commit(table, writes)).ok).toBe(true);
      expect(table.row("users", deleteKey(userId))).toMatchObject({
        user_id: userId,
        idp: "github",
        subject: GH.subject,
        cognito_sub: GH.cognitoSub,
        reserved_at: NOW_ISO,
        attempt_id: ATTEMPT,
        lease_key: LEASE_KEY,
        lease_until: new Date(NOW + LOGIN_DELETE_LEASE_MS).toISOString(),
        version: 1,
      });
    });

    it("take: 読んだ後に予約の行ができていると [0] が外れ、何も書かない", async () => {
      const { table, userId } = await twoLogins();
      const writes = buildReservation("take", await readUnlink(table, userId), run());
      seedLease(table, userId);
      const before = usersRows(table);
      expect(failedIndexes(await commit(table, writes))).toEqual([0]);
      expect(usersRows(table)).toEqual(before);
    });

    it("takeover: 期限を過ぎた予約を引き継ぎ、attempt_id・lease_key・lease_until を自分の値にし、reserved_at は残す", async () => {
      const { table, userId } = await twoLogins();
      const reservedAt = new Date(NOW - 600_000).toISOString();
      seedLease(table, userId, { lease_until: new Date(NOW - 1).toISOString(), reserved_at: reservedAt });
      expect((await commit(table, buildReservation("takeover", await readUnlink(table, userId), run()))).ok).toBe(true);
      expect(table.row("users", deleteKey(userId))).toMatchObject({
        attempt_id: ATTEMPT,
        lease_key: LEASE_KEY,
        lease_until: new Date(NOW + LOGIN_DELETE_LEASE_MS).toISOString(),
        reserved_at: reservedAt,
        version: 2,
      });
    });

    it("takeover: lease_until が今と同じ時刻なら条件が外れる（今より前だけが通る。1 ミリ秒前は通る）", async () => {
      const { table, userId } = await twoLogins();
      seedLease(table, userId, { lease_until: NOW_ISO });
      expect(failedIndexes(await commit(table, buildReservation("takeover", await readUnlink(table, userId), run())))).toEqual([0]);
      patch(table, deleteKey(userId), { lease_until: new Date(NOW - 1).toISOString() });
      expect((await commit(table, buildReservation("takeover", await readUnlink(table, userId), run()))).ok).toBe(true);
    });

    it("takeover: 期限の前なら [0] が外れる", async () => {
      const { table, userId } = await twoLogins();
      seedLease(table, userId, { lease_until: new Date(NOW + 1).toISOString() });
      expect(failedIndexes(await commit(table, buildReservation("takeover", await readUnlink(table, userId), run())))).toEqual([0]);
    });

    it.each([
      ["idp", { idp: "google" as const }],
      ["subject", { subject: "acme-github-2" }],
      ["cognito_sub", { cognito_sub: "acme-sub-x" }],
    ])("takeover: 予約の行の %s が自分の値と違うと [0] が外れる", async (_column, over) => {
      const { table, userId } = await twoLogins();
      seedLease(table, userId, { lease_until: new Date(NOW - 1).toISOString() });
      const read = await readUnlink(table, userId);
      patch(table, deleteKey(userId), over);
      expect(failedIndexes(await commit(table, buildReservation("takeover", read, run())))).toEqual([0]);
    });

    it("extend: 自分の attempt_id の予約は期限の前でも lease_until だけを延ばす", async () => {
      const { table, userId } = await twoLogins();
      seedLease(table, userId, { attempt_id: ATTEMPT, lease_key: LEASE_KEY, lease_until: new Date(NOW + 1000).toISOString() });
      const later = NOW + 5000;
      expect((await commit(table, buildReservation("extend", await readUnlink(table, userId), run({ nowMs: later })))).ok).toBe(true);
      expect(table.row("users", deleteKey(userId))).toMatchObject({ attempt_id: ATTEMPT, lease_key: LEASE_KEY, lease_until: new Date(later + LOGIN_DELETE_LEASE_MS).toISOString() });
    });

    it("extend: attempt_id が違うと、冪等キーが同じでも [0] が外れる", async () => {
      const { table, userId } = await twoLogins();
      seedLease(table, userId, { attempt_id: OTHER_ATTEMPT, lease_key: LEASE_KEY });
      expect(failedIndexes(await commit(table, buildReservation("extend", await readUnlink(table, userId), run())))).toEqual([0]);
    });

    it("[1]: 読んだ後に login_count が 1 になっていると外れる（最後のログインを残す。L2）", async () => {
      const { table, userId } = await twoLogins();
      const writes = buildReservation("take", await readUnlink(table, userId), run());
      patch(table, userKeyOf(userId), { login_count: 1 });
      expect(failedIndexes(await commit(table, writes))).toEqual([1]);
      expect(table.row("users", deleteKey(userId))).toBeUndefined();
    });

    it("[2]: 読んだ後にログインの組の bound_auth_time が変わっていると外れる", async () => {
      const { table, userId } = await twoLogins();
      const writes = buildReservation("take", await readUnlink(table, userId), run());
      patch(table, ghLoginKey(userId), { bound_auth_time: NOW_ISO });
      expect(failedIndexes(await commit(table, writes))).toEqual([2]);
    });

    it("[3]: 読んだ後に対応の行が別の利用者のものになっていると外れる", async () => {
      const { table, userId } = await twoLogins();
      const writes = buildReservation("take", await readUnlink(table, userId), run());
      patch(table, bindingKey(GH.cognitoSub), { user_id: "usr_01890a5d-ac96-774b-bcce-000000000002" });
      expect(failedIndexes(await commit(table, writes))).toEqual([3]);
    });
  });

  describe("buildUnlink", () => {
    async function reserved(): Promise<{ table: FakeTable; userId: Id<"usr"> }> {
      const { table, userId } = await twoLogins();
      expect((await commit(table, buildReservation("take", await readUnlink(table, userId), run()))).ok).toBe(true);
      return { table, userId };
    }

    it("ログインの組・一意の行・対応の行・予約の行を消し、login_count を 1 引く（条件 14 の行の部分）", async () => {
      const { table, userId } = await reserved();
      const read = await readUnlink(table, userId);
      expect((await commit(table, buildUnlink(read, ATTEMPT))).ok).toBe(true);
      expect(table.row("users", ghLoginKey(userId))).toBeUndefined();
      expect(table.row("users", ghSubjectKey)).toBeUndefined();
      expect(table.row("users", bindingKey(GH.cognitoSub))).toBeUndefined();
      expect(table.row("users", deleteKey(userId))).toBeUndefined();
      expect(table.row("users", userKeyOf(userId))).toMatchObject({ login_count: 1, version: read.user.row.version + 1 });
      // 残すログイン（Google）の行は残る
      expect(table.row("users", bindingKey("acme-sub-a"))).toBeDefined();
    });

    it("予約の attempt_id が自分の実行でなければ予約の行の件が外れ、何も消さない", async () => {
      const { table, userId } = await reserved();
      const writes = buildUnlink(await readUnlink(table, userId), OTHER_ATTEMPT);
      const before = usersRows(table);
      const outcome = await commit(table, writes);
      expect(outcome.ok).toBe(false);
      expect(outcome.ok ? [] : outcome.failed.map((f) => writes[f.index]?.key.sk)).toEqual(["LOGIN_DELETE"]);
      expect(usersRows(table)).toEqual(before);
    });

    it("外れたときの扱い: ログインの組と一意の行は version_mismatch、対応の行と予約の行は state_mismatch、利用者の行は rebuild", async () => {
      const { table, userId } = await reserved();
      const writes = buildUnlink(await readUnlink(table, userId), ATTEMPT);
      const rules = Object.fromEntries(writes.map((w) => [`${w.key.pk}|${w.key.sk}`, `${w.op}:${w.onConflict}`]));
      expect(rules).toEqual({
        [`USER#${userId}|LOGIN#github#${GH.subject}`]: "delete:version_mismatch",
        [`LOGIN#github#${GH.subject}|LOGIN`]: "delete:version_mismatch",
        [`COGNITO#${GH.cognitoSub}|COGNITO`]: "delete:state_mismatch",
        [`USER#${userId}|LOGIN_DELETE`]: "delete:state_mismatch",
        [`USER#${userId}|USER`]: "put:rebuild",
      });
    });

    it("読んだ後に利用者の行が書き換わると、利用者の行の件が rebuild で外れる", async () => {
      const { table, userId } = await reserved();
      const writes = buildUnlink(await readUnlink(table, userId), ATTEMPT);
      const userRow = table.row("users", userKeyOf(userId)) as Record<string, unknown>;
      patch(table, userKeyOf(userId), { version: (userRow.version as number) + 1 });
      const outcome = await commit(table, writes);
      expect(outcome.ok ? [] : outcome.failed.map((f) => f.onConflict)).toEqual(["rebuild"]);
    });
  });

  describe("planUnlink（条件 15・16・68）", () => {
    const plan = async (setup: (table: FakeTable, userId: Id<"usr">) => void = () => {}, it = item(), loginCount = 2) => {
      const { table, userId } = await twoLogins(loginCount);
      setup(table, userId);
      return planUnlink(await readUnlink(table, userId), it, { attemptId: ATTEMPT, nowMs: NOW });
    };

    it("アイテムの bound_auth_time がログインの組の行と違う（読んだ後に結び直した）→ version_mismatch（条件 16）", async () => {
      expect(await plan(undefined, item({ boundAuthTime: AUTH_ISO }))).toEqual({ kind: "reject", reason: "version_mismatch" });
    });

    it("対応の行が無い → state_mismatch（条件 16）", async () => {
      expect(await plan((t) => t.remove("users", bindingKey(GH.cognitoSub)))).toEqual({ kind: "reject", reason: "state_mismatch" });
    });

    it("対応の行が別の利用者のもの → state_mismatch（条件 16）", async () => {
      expect(await plan((t) => patch(t, bindingKey(GH.cognitoSub), { user_id: "usr_01890a5d-ac96-774b-bcce-000000000002" }))).toEqual({ kind: "reject", reason: "state_mismatch" });
    });

    it("login_count が 1 → last_login で予約を取らない（条件 15・68）", async () => {
      expect(await plan(undefined, item(), 1)).toEqual({ kind: "reject", reason: "last_login" });
    });

    it("別のログインの予約がある → 期限の前でも後でも login_delete_in_progress（条件 15）", async () => {
      for (const leaseUntil of [NOW + 60_000, NOW - 60_000]) {
        const out = await plan((t, u) => seedLease(t, u, { idp: "google", subject: "acme-google-1", cognito_sub: "acme-sub-a", lease_until: new Date(leaseUntil).toISOString() }));
        expect(out).toEqual({ kind: "reject", reason: "login_delete_in_progress" });
      }
    });

    it("同じログインの予約・期限の前・同じ attempt_id → proceed（extend）", async () => {
      expect(await plan((t, u) => seedLease(t, u, { attempt_id: ATTEMPT }))).toEqual({ kind: "proceed", lease: "extend" });
    });

    it("同じログインの予約・期限の前・attempt_id が違い lease_key が同じ冪等キー → unsettled", async () => {
      expect(await plan((t, u) => seedLease(t, u, { lease_key: LEASE_KEY }))).toEqual({ kind: "unsettled" });
    });

    it("同じログインの予約・期限の前・attempt_id も lease_key も違う → login_delete_in_progress", async () => {
      expect(await plan((t, u) => seedLease(t, u))).toEqual({ kind: "reject", reason: "login_delete_in_progress" });
    });

    it("同じログインの予約・lease_until が今以前（今と同じ時刻を含む）→ proceed（takeover）", async () => {
      for (const leaseUntil of [NOW, NOW - 1]) {
        expect(await plan((t, u) => seedLease(t, u, { lease_until: new Date(leaseUntil).toISOString() }))).toEqual({ kind: "proceed", lease: "takeover" });
      }
    });

    it("lease_until が今より 1 ミリ秒後なら、まだ期限の前として扱う", async () => {
      expect(await plan((t, u) => seedLease(t, u, { lease_until: new Date(NOW + 1).toISOString() }))).toEqual({ kind: "reject", reason: "login_delete_in_progress" });
    });

    it("予約の行が無い → proceed（take）", async () => {
      expect(await plan()).toEqual({ kind: "proceed", lease: "take" });
    });

    it("当たる理由が重なると bound_auth_time の違い・対応の行が無い・login_count が 1 の順で最初の理由を返す", async () => {
      const noBinding = (t: FakeTable) => t.remove("users", bindingKey(GH.cognitoSub));
      expect(await plan(noBinding, item({ boundAuthTime: AUTH_ISO }), 1)).toEqual({ kind: "reject", reason: "version_mismatch" });
      expect(await plan(noBinding, item(), 1)).toEqual({ kind: "reject", reason: "state_mismatch" });
      expect(await plan((t, u) => seedLease(t, u), item(), 1)).toEqual({ kind: "reject", reason: "last_login" });
    });
  });

  describe("deleteCognitoUser", () => {
    const notFound = () => Object.assign(new Error("not found"), { name: "UserNotFoundException" });
    function cognitoOf(over: Partial<{ user: CognitoAdminUser | null; signOut: () => Promise<void>; remove: () => Promise<void> }> = {}) {
      const calls: string[] = [];
      const user: CognitoAdminUser | null = over.user === undefined ? { sub: GH.cognitoSub, identities: [], email: null, emailVerified: false } : over.user;
      const admin: CognitoAdmin = {
        getUser: async (username) => {
          calls.push(`getUser:${username}`);
          return user;
        },
        globalSignOut: async (username) => {
          calls.push(`globalSignOut:${username}`);
          await over.signOut?.();
        },
        deleteUser: async (username) => {
          calls.push(`deleteUser:${username}`);
          await over.remove?.();
        },
      };
      return { admin, calls };
    }

    it("読んで、サインアウトさせ、消す 3 つをこの順に 1 回ずつ送り deleted を返す", async () => {
      const { admin, calls } = cognitoOf();
      expect(await deleteCognitoUser(admin, GH.username, GH.cognitoSub)).toBe("deleted");
      expect(calls).toEqual([`getUser:${GH.username}`, `globalSignOut:${GH.username}`, `deleteUser:${GH.username}`]);
    });

    it.each([
      ["利用者が無い", null],
      ["別の sub の利用者（作り直された）", { sub: "acme-sub-other", identities: [], email: null, emailVerified: false }],
    ])("%s → 残る 2 つを呼ばずに absent", async (_name, user) => {
      const { admin, calls } = cognitoOf({ user });
      expect(await deleteCognitoUser(admin, GH.username, GH.cognitoSub)).toBe("absent");
      expect(calls).toEqual([`getUser:${GH.username}`]);
    });

    it("サインアウトの UserNotFoundException は済みとして削除へ進み、削除の UserNotFoundException も済みとして deleted を返す", async () => {
      const { admin, calls } = cognitoOf({
        signOut: async () => {
          throw notFound();
        },
        remove: async () => {
          throw notFound();
        },
      });
      expect(await deleteCognitoUser(admin, GH.username, GH.cognitoSub)).toBe("deleted");
      expect(calls).toHaveLength(3);
    });

    it("サインアウトのほかの失敗は投げ、削除を送らない", async () => {
      const { admin, calls } = cognitoOf({
        signOut: async () => {
          throw Object.assign(new Error("throttled"), { name: "TooManyRequestsException" });
        },
      });
      await expect(deleteCognitoUser(admin, GH.username, GH.cognitoSub)).rejects.toThrow("throttled");
      expect(calls).toEqual([`getUser:${GH.username}`, `globalSignOut:${GH.username}`]);
    });

    it("削除のほかの失敗は投げる", async () => {
      const { admin } = cognitoOf({
        remove: async () => {
          throw Object.assign(new Error("internal"), { name: "InternalErrorException" });
        },
      });
      await expect(deleteCognitoUser(admin, GH.username, GH.cognitoSub)).rejects.toThrow("internal");
    });
  });
  describe("loginsDeleteHandler（dispatch を通す。条件 14〜18・56〜66・68）", () => {
    const T0 = NOW;
    const K1 = "0193a1b2-0000-7000-8000-0000000000a1";
    const K2 = "0193a1b2-0000-7000-8000-0000000000a2";
    const K3 = "0193a1b2-0000-7000-8000-0000000000a3";
    const GOOGLE = { idp: "google", subject: "acme-google-1", username: "google_acme-sub-a", sub: "acme-sub-a" } as const;
    const SIGNED_MAX_MS = API_FUNCTION_TIMING.signedRequestMaxAgeSeconds * 1000;
    const PROCESSING_MS = API_FUNCTION_TIMING.processingMarginSeconds * 1000;
    const SKEW_MS = API_FUNCTION_TIMING.clockSkewMarginSeconds * 1000;
    const FUNCTION_MS = API_FUNCTION_TIMING.functionTimeoutSeconds * 1000;
    const ghItem = (key: string, over: Record<string, unknown> = {}) => ({ idp: "github", subject: GH.subject, bound_auth_time: GH_ISO, idempotency_key: key, ...over });
    const googleItem = (key: string) => ({ idp: "google", subject: GOOGLE.subject, bound_auth_time: AUTH_ISO, idempotency_key: key });
    const success = { ok: true, item: { idp: "github", subject: GH.subject } };
    const refused = (status: number, reason: string) => ({ ok: false, status, reason });
    const unavailable = { kind: "problem", status: 503, reason: "unavailable" };
    const notFound = () => Object.assign(new Error("not found"), { name: "UserNotFoundException" });

    // 実行ごとの擬似の時計の針（実行の時計はこの値だけを読む）
    type Run = { ms: number };
    type Name = "globalSignOut" | "deleteUser";

    // 擬似の利用者プールと網。署名した時刻から 5 分を過ぎて届いた要求は拒む。止めた要求は、テストが届ける時刻を決めて放す
    function fakePool(users: Record<string, string>) {
      const subs = new Map(Object.entries(users));
      const signedOut = new Set<string>();
      const calls: string[] = [];
      const holds: { name: Name; signedAt: number | null }[] = [];
      const failures: { name: Name; error: Error }[] = [];
      const afterApply = new Map<Name, () => void>();
      const stuck: { name: Name; username: string; signedAt: number; deliver: (at: number) => "applied" | "rejected"; timeout: () => void }[] = [];

      function apply(name: Name, username: string): void {
        calls.push(`${name}:${username}`);
        const sub = subs.get(username);
        if (sub === undefined) throw notFound();
        if (name === "globalSignOut") signedOut.add(sub);
        else subs.delete(username);
        afterApply.get(name)?.();
      }

      function admin(run: Run): CognitoAdmin {
        async function send(name: Name, username: string): Promise<void> {
          const failure = failures.findIndex((f) => f.name === name);
          if (failure >= 0) {
            calls.push(`${name}:${username}`);
            throw failures.splice(failure, 1)[0]?.error;
          }
          const hold = holds.findIndex((h) => h.name === name);
          if (hold < 0) return apply(name, username);
          const signedAt = holds.splice(hold, 1)[0]?.signedAt ?? run.ms;
          await new Promise<void>((resolve, reject) => {
            let pending = true;
            const settle = (error?: unknown): void => {
              if (!pending) return;
              pending = false;
              if (error === undefined) resolve();
              else reject(error);
            };
            stuck.push({
              name,
              username,
              signedAt,
              deliver(at) {
                if (at - signedAt > SIGNED_MAX_MS) {
                  settle(Object.assign(new Error("signature expired"), { name: "InvalidSignatureException" }));
                  return "rejected";
                }
                try {
                  apply(name, username);
                  settle();
                } catch (e) {
                  settle(e);
                }
                return "applied";
              },
              timeout: () => settle(Object.assign(new Error("timeout"), { name: "TimeoutError" })),
            });
          });
        }
        return {
          async getUser(username) {
            calls.push(`getUser:${username}`);
            const sub = subs.get(username);
            return sub === undefined ? null : { sub, identities: [], email: null, emailVerified: false };
          },
          globalSignOut: (username) => send("globalSignOut", username),
          deleteUser: (username) => send("deleteUser", username),
        };
      }

      return {
        admin,
        subs,
        signedOut,
        calls,
        stuck,
        hold: (name: Name, signedAt: number | null = null) => holds.push({ name, signedAt }),
        failOnce: (name: Name, error: Error) => failures.push({ name, error }),
        onApply: (name: Name, run: () => void) => afterApply.set(name, run),
        recreate: (username: string, sub: string) => subs.set(username, sub),
      };
    }

    async function world() {
      const { table, userId } = await twoLogins();
      const pool = fakePool({ [GH.username]: GH.cognitoSub, [GOOGLE.username]: GOOGLE.sub });
      return { table, userId, pool };
    }
    type World = Awaited<ReturnType<typeof world>>;

    const authSetup: AuthSetup = {
      cognito: async () => {
        throw new Error("呼ばれない");
      },
      webhookSecret: null,
      clock,
      readers: {
        userOfSubject: async () => null,
        loginState: async () => ({ binding: null, revocation: null }),
        cognitoIdentity: async () => null,
        delegation: async () => null,
        machine: async () => null, mission: async () => null, connectedSession: async () => null,
      },
    };

    // 実行ごとの時計・Cognito の網を持つ dispatch への入口（人の主体はサインインしている Google のセッション）
    function harness(w: World, run: Run, over: { db?: Db; wrap?: (inner: Handler) => Handler; closeEditors?: UserModuleDeps["closeEditors"] } = {}) {
      const runClock = createClock(() => run.ms);
      const moduleDeps: UserModuleDeps = { cognito: w.pool.admin(run), clock: runClock, config: CONFIG, link: noLink, ...(over.closeEditors === undefined ? {} : { closeEditors: over.closeEditors }) };
      const inner = createUserHandlers(moduleDeps)["logins.delete"];
      const op = operationByName("logins.delete");
      if (op === undefined) throw new Error("logins.delete が操作の表に無い");
      const dispatchDeps: DispatchDeps = {
        operations: [op],
        handlers: { "logins.delete": over.wrap?.(inner) ?? inner },
        scope: fakeScope(w.table),
        auth: authSetup,
        db: over.db ?? w.table.db,
        clock: runClock,
        log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => undefined),
      };
      return (item: unknown): Promise<DispatchResult> =>
        dispatch({ endpoint: "user", channel: "screen", operation: "logins.delete", token: null, principal: humanOf(w.userId), items: [item], requestId: "req-1", remainingMs: () => 10_000 }, dispatchDeps);
    }
    const first = async (promise: Promise<DispatchResult>) => {
      const result = await promise;
      return result.kind === "items" ? result.items[0] : result;
    };

    // フィンガープリントの計算が非同期の暗号を使うため、待つ回数ではなく条件を待つ
    const until = (done: () => boolean): Promise<void> => vi.waitFor(() => expect(done()).toBe(true), { timeout: 5_000, interval: 1 });

    // 要求 1 が予約を取り、Cognito の呼び出し name を網に止められた状態から始める
    async function stuckAt(name: Name, over: { key?: string; signedAt?: number; run?: Run } = {}) {
      const w = await world();
      w.pool.hold(name, over.signedAt ?? null);
      const done = harness(w, over.run ?? { ms: T0 })(ghItem(over.key ?? K1));
      await until(() => w.pool.stuck.length === 1);
      const held = w.pool.stuck[0];
      if (held === undefined) throw new Error("止めた呼び出しが無い");
      return { w, done, held };
    }

    const reservationOf = (w: World) => w.table.row("users", deleteKey(w.userId));
    const ghLoginOf = (w: World) => w.table.row("users", ghLoginKey(w.userId));
    const idempotencyStateOf = (w: World, key: string) => w.table.rows("idempotency").find((r) => r["key"] === key)?.["state"];
    const cognitoCalls = (w: World) => [...w.pool.calls];

    it("成功: 3 行と予約の行が消え login_count が 1 減り、Cognito を読み・サインアウトさせ・消す順に 1 回ずつ呼ぶ（条件 14）", async () => {
      const w = await world();
      expect(await first(harness(w, { ms: T0 })(ghItem(K1)))).toEqual(success);
      expect(ghLoginOf(w)).toBeUndefined();
      expect(w.table.row("users", ghSubjectKey)).toBeUndefined();
      expect(w.table.row("users", bindingKey(GH.cognitoSub))).toBeUndefined();
      expect(reservationOf(w)).toBeUndefined();
      expect(w.table.row("users", userKeyOf(w.userId))).toMatchObject({ login_count: 1 });
      expect(w.pool.calls).toEqual([`getUser:${GH.username}`, `globalSignOut:${GH.username}`, `deleteUser:${GH.username}`]);
      expect(w.pool.signedOut.has(GH.cognitoSub)).toBe(true);
      expect(w.pool.subs.has(GH.username)).toBe(false);
    });

    it("確定の後に、解除したログインの Cognito の主体で開いたセッションのエディターを、どのサインインのものも閉じる", async () => {
      const w = await world();
      const closed: unknown[] = [];
      expect(await first(harness(w, { ms: T0 }, { closeEditors: async (_db, userId, opener) => closed.push([userId, opener]) })(ghItem(K1)))).toEqual(success);
      expect(closed).toEqual([[w.userId, { cognitoSub: GH.cognitoSub }]]);
    });

    it("断ったときは、エディターを閉じない", async () => {
      const { table, userId } = await twoLogins(1);
      const w = { table, userId, pool: fakePool({ [GH.username]: GH.cognitoSub, [GOOGLE.username]: GOOGLE.sub }) };
      const closed: unknown[] = [];
      expect(await first(harness(w, { ms: T0 }, { closeEditors: async (_db, id, opener) => closed.push([id, opener]) })(ghItem(K1)))).toEqual(refused(409, "last_login"));
      expect(closed).toEqual([]);
    });

    it("要求を送ったセッション自身のログインの連携を解除すると確定し、次の要求は 401 session_ended になる（条件 14・68）", async () => {
      const w = await world();
      expect(await first(harness(w, { ms: T0 })(googleItem(K1)))).toEqual({ ok: true, item: { idp: "google", subject: GOOGLE.subject } });
      expect(w.table.row("users", bindingKey(GOOGLE.sub))).toBeUndefined();
      const authDeps: AuthDeps = {
        ...authSetup,
        cognito: async () => ({ ok: true, value: { sub: GOOGLE.sub, username: GOOGLE.username, authTime: AUTH_SEC, originJti: "acme-jti-a" } }),
        readers: { ...createAuthReaders(w.table.db, { ...noCognito, getUser: async () => null }, IDPS), delegation: async () => null, machine: async () => null, mission: async () => null, connectedSession: async () => null },
        db: w.table.db,
        seatsOf: async () => [],
      };
      expect(await authenticate({ endpoint: "user", operation: "users.get", token: "aaa.bbb.ccc" }, authDeps)).toEqual({ ok: false, reason: "session_ended" });
    });

    it("最後の 1 つのログイン（login_count が 1）は 409 last_login で、予約を取らず Cognito を呼ばず何も変えない（条件 15・68）", async () => {
      const w = await world();
      patch(w.table, userKeyOf(w.userId), { login_count: 1 });
      const before = w.table.rows("users");
      expect(await first(harness(w, { ms: T0 })(ghItem(K1)))).toEqual(refused(409, "last_login"));
      expect(cognitoCalls(w)).toEqual([]);
      expect(reservationOf(w)).toBeUndefined();
      expect(w.table.rows("users")).toEqual(before);
    });

    it("並んだ別々のログインの連携の解除は、予約を取った片方だけが Cognito を呼んで確定し、もう片方は予約の読みが古くても Cognito を呼ばず 409 login_delete_in_progress（条件 15）", async () => {
      const w = await world();
      w.pool.hold("globalSignOut");
      const a = harness(w, { ms: T0 })(ghItem(K1));
      await until(() => w.pool.stuck.length === 1);
      // 後の要求は、予約を取る前の読み（予約の行が無い）で進み、予約の件が外れる
      const real = w.table.db.get;
      const stale: Db = { ...w.table.db, get: async (table, key, consistent) => (key.sk === "LOGIN_DELETE" ? null : real(table, key, consistent)) };
      expect(await first(harness(w, { ms: T0 }, { db: stale })(googleItem(K2)))).toEqual(refused(409, "login_delete_in_progress"));
      // 止めたサインアウトは網に届くまで数えない。後の要求は何も呼んでいない
      expect(cognitoCalls(w)).toEqual([`getUser:${GH.username}`]);

      w.pool.stuck[0]?.deliver(T0);
      expect(await first(a)).toEqual(success);
      expect(w.pool.calls.filter((c) => c.startsWith("getUser"))).toHaveLength(1);
      expect(w.pool.calls.filter((c) => c.startsWith("deleteUser"))).toHaveLength(1);
      expect(w.table.row("users", userKeyOf(w.userId))).toMatchObject({ login_count: 1 });
      // 最後に残る 1 つの Cognito の利用者は残る
      expect(w.pool.subs.size).toBe(1);
      expect(w.pool.subs.get(GOOGLE.username)).toBe(GOOGLE.sub);
    });

    describe("書く前の照合（条件 16）", () => {
      it("フロントが読んだ後に結び直されたログイン（bound_auth_time が違う）は 409 version_mismatch", async () => {
        const w = await world();
        expect(await first(harness(w, { ms: T0 })(ghItem(K1, { bound_auth_time: AUTH_ISO })))).toEqual(refused(409, "version_mismatch"));
        expect(cognitoCalls(w)).toEqual([]);
        expect(reservationOf(w)).toBeUndefined();
      });

      it.each([
        ["対応の行が無い", (w: World) => w.table.remove("users", bindingKey(GH.cognitoSub))],
        ["対応の行が別の利用者のもの", (w: World) => patch(w.table, bindingKey(GH.cognitoSub), { user_id: "usr_01890a5d-ac96-774b-bcce-000000000099" })],
      ])("%s → 409 state_mismatch", async (_name, tamper) => {
        const w = await world();
        tamper(w);
        expect(await first(harness(w, { ms: T0 })(ghItem(K1)))).toEqual(refused(409, "state_mismatch"));
        expect(cognitoCalls(w)).toEqual([]);
        expect(reservationOf(w)).toBeUndefined();
      });

      it("ログインの組の行が無ければ 404 not_found（解除の確定の後に届いた遅れた要求。Cognito を呼ばない）", async () => {
        const w = await world();
        w.table.remove("users", ghLoginKey(w.userId));
        expect(await first(harness(w, { ms: T0 })(ghItem(K1)))).toEqual(refused(404, "not_found"));
        expect(cognitoCalls(w)).toEqual([]);
      });
    });

    describe("予約を取る件の外れの理由（checkRequester の結果の対応表）", () => {
      async function withVerdict(verdict: RequesterVerdict) {
        const w = await world();
        const handler = loginsDeleteHandler({ cognito: w.pool.admin({ ms: T0 }), clock, config: CONFIG, link: noLink });
        const checked: (readonly TransactItem[])[] = [];
        const checkRequester = (async (writes: readonly TransactItem[]) => {
          checked.push(writes);
          return verdict;
        }) as unknown as HandlerContext["checkRequester"];
        const out = await handler(ghItem(K1), ctxOf(w.table, humanOf(w.userId), { checkRequester, attemptId: ATTEMPT }));
        return { w, out, checked };
      }

      it.each([
        [[0], "login_delete_in_progress"],
        [[1], "last_login"],
        [[2], "version_mismatch"],
        [[3], "state_mismatch"],
        [[1, 3], "last_login"],
      ])("write_failed %j → 409 %s。書き込みを返さず Cognito を呼ばない", async (failed, reason) => {
        const { w, out, checked } = await withVerdict({ kind: "write_failed", failed });
        expect(out.result).toEqual(refused(409, reason));
        expect(out.writes).toEqual([]);
        expect(checked).toHaveLength(1);
        expect(checked[0]).toHaveLength(4);
        expect(cognitoCalls(w)).toEqual([]);
      });

      it("requester_failed は書き込みを返さず Cognito を呼ばない（dispatch が 409 state_mismatch にする）", async () => {
        const { w, out } = await withVerdict({ kind: "requester_failed" });
        expect(out.writes).toEqual([]);
        expect(cognitoCalls(w)).toEqual([]);
      });

      it("committed のときだけ Cognito を呼び、続けて確定の 5 件を返す", async () => {
        const { w, out } = await withVerdict({ kind: "committed" });
        expect(out.result).toEqual(success);
        expect(out.writes).toHaveLength(5);
        expect(cognitoCalls(w)).toEqual([`getUser:${GH.username}`, `globalSignOut:${GH.username}`, `deleteUser:${GH.username}`]);
      });

      it("同じ冪等キーの前の実行がリースを持つときは、予約を取らず Cognito を呼ばず unsettled を返す", async () => {
        const w = await world();
        seedLease(w.table, w.userId, { attempt_id: OTHER_ATTEMPT, lease_key: K1, lease_until: new Date(NOW + 60_000).toISOString(), cognito_sub: GH.cognitoSub });
        const handler = loginsDeleteHandler({ cognito: w.pool.admin({ ms: T0 }), clock, config: CONFIG, link: noLink });
        const checkRequester = vi.fn();
        const out = await handler(ghItem(K1), ctxOf(w.table, humanOf(w.userId), { checkRequester: checkRequester as unknown as HandlerContext["checkRequester"], attemptId: ATTEMPT }));
        expect(out).toMatchObject({ unsettled: true, writes: [] });
        expect(checkRequester).not.toHaveBeenCalled();
        expect(cognitoCalls(w)).toEqual([]);
      });
    });

    it("Cognito の呼び出しが失敗すると 503 で、ログインの行は変わらず予約が残る。期限の前の再実行は Cognito を呼ばず、期限の後は引き継いでサインアウトからやり直して確定する（条件 17）", async () => {
      const w = await world();
      w.pool.failOnce("globalSignOut", Object.assign(new Error("throttled"), { name: "TooManyRequestsException" }));
      expect(await harness(w, { ms: T0 })(ghItem(K1))).toEqual(unavailable);
      expect(ghLoginOf(w)).toBeDefined();
      expect(reservationOf(w)).toMatchObject({ lease_key: K1 });
      expect(cognitoCalls(w)).toEqual([`getUser:${GH.username}`, `globalSignOut:${GH.username}`]);

      // 実行のリースの期限の前: 新しい冪等キーは login_delete_in_progress、同じ冪等キー（冪等キーのリースの後）は保存されない in_progress
      const within = T0 + IDEMPOTENCY_LEASE_MS + 10_000;
      expect(await first(harness(w, { ms: within })(ghItem(K2)))).toEqual(refused(409, "login_delete_in_progress"));
      expect(await first(harness(w, { ms: within })(ghItem(K1)))).toEqual(refused(409, "in_progress"));
      expect(idempotencyStateOf(w, K1)).toBe("leased");
      expect(cognitoCalls(w)).toHaveLength(2);

      // 期限の後: リースを引き継ぎ、AdminGetUser から読み直して続きから再開する
      expect(await first(harness(w, { ms: T0 + LOGIN_DELETE_LEASE_MS + 1 })(ghItem(K1)))).toEqual(success);
      expect(cognitoCalls(w).slice(2)).toEqual([`getUser:${GH.username}`, `globalSignOut:${GH.username}`, `deleteUser:${GH.username}`]);
      expect(reservationOf(w)).toBeUndefined();
      expect(ghLoginOf(w)).toBeUndefined();
    });

    it("Cognito の利用者を消した後に確定が届かなくても、ログインの行と予約が残り、期限の後に改めて解除すると確定する（条件 18）", async () => {
      const w = await world();
      w.pool.onApply("deleteUser", () => w.table.failNext("unavailable"));
      // 確定のトランザクションは記録の行を含むため、届かないと audit_unavailable
      expect(await harness(w, { ms: T0 })(ghItem(K1))).toMatchObject({ kind: "problem", status: 503 });
      expect(w.pool.subs.has(GH.username)).toBe(false);
      expect(ghLoginOf(w)).toBeDefined();
      expect(reservationOf(w)).toBeDefined();
      expect(w.table.row("users", userKeyOf(w.userId))).toMatchObject({ login_count: 2 });

      expect(await first(harness(w, { ms: T0 + 30_000 })(ghItem(K2)))).toEqual(refused(409, "login_delete_in_progress"));
      const before = cognitoCalls(w).length;
      expect(await first(harness(w, { ms: T0 + LOGIN_DELETE_LEASE_MS + 1 })(ghItem(K3)))).toEqual(success);
      // 引き継いだ実行は読み直すだけで、消す呼び出しを送らない
      expect(cognitoCalls(w).slice(before)).toEqual([`getUser:${GH.username}`]);
      expect(reservationOf(w)).toBeUndefined();
      expect(ghLoginOf(w)).toBeUndefined();
      expect(w.table.row("users", userKeyOf(w.userId))).toMatchObject({ login_count: 1 });
    });

    it("予約のトランザクションが確定した後に表が通信の例外を投げると 503 で、Cognito を呼ばず予約が残る。期限の前の同じ冪等キーは保存されない in_progress、期限の後は引き継いで確定する（条件 56）", async () => {
      const w = await world();
      const { transactWrite } = w.table.db;
      let armed = true;
      const db: Db = {
        ...w.table.db,
        async transactWrite(items) {
          await transactWrite(items);
          if (armed && items.some((i) => i.key.sk === "LOGIN_DELETE")) {
            armed = false;
            throw Object.assign(new Error("socket hang up"), { name: "TimeoutError" });
          }
        },
      };
      expect(await harness(w, { ms: T0 }, { db })(ghItem(K1))).toEqual(unavailable);
      expect(cognitoCalls(w)).toEqual([]);
      expect(reservationOf(w)).toMatchObject({ lease_key: K1 });

      expect(await first(harness(w, { ms: T0 + IDEMPOTENCY_LEASE_MS + 10_000 }, { db })(ghItem(K1)))).toEqual(refused(409, "in_progress"));
      expect(idempotencyStateOf(w, K1)).toBe("leased");
      expect(cognitoCalls(w)).toEqual([]);

      expect(await first(harness(w, { ms: T0 + LOGIN_DELETE_LEASE_MS + 1 }, { db })(ghItem(K1)))).toEqual(success);
      expect(idempotencyStateOf(w, K1)).toBe("settled");
      expect(reservationOf(w)).toBeUndefined();
    });

    it("同じ冪等キーの別の実行が重なる: 期限の前の送り直しは Cognito を呼ばず in_progress、期限の後は引き継いで済ませ、止めておいた古い削除は作り直した利用者を消さない（条件 57）", async () => {
      const { w, done, held } = await stuckAt("deleteUser");
      expect(cognitoCalls(w)).toEqual([`getUser:${GH.username}`, `globalSignOut:${GH.username}`]);

      expect(await first(harness(w, { ms: T0 + IDEMPOTENCY_LEASE_MS + 1_000 })(ghItem(K1)))).toEqual(refused(409, "in_progress"));
      expect(cognitoCalls(w)).toHaveLength(2);
      expect(idempotencyStateOf(w, K1)).toBe("leased");

      const takeoverAt = T0 + LOGIN_DELETE_LEASE_MS + 1;
      expect(await first(harness(w, { ms: takeoverAt })(ghItem(K1)))).toEqual(success);
      expect(idempotencyStateOf(w, K1)).toBe("settled");
      expect(w.pool.subs.has(GH.username)).toBe(false);

      w.pool.recreate(GH.username, "acme-sub-g2");
      expect(held.deliver(takeoverAt + 1_000)).toBe("rejected");
      expect(w.pool.subs.get(GH.username)).toBe("acme-sub-g2");
      expect(await done).toEqual(unavailable);
    });

    it("別の冪等キーの要求は、期限の前（ちょうどの時刻を含む）は引き継げず、期限の後に引き継ぐ。古い削除は拒まれ、確定の後に届いた遅れた要求は Cognito を呼ばない（条件 58）", async () => {
      const { w, done, held } = await stuckAt("deleteUser");
      const calls = cognitoCalls(w);
      expect(await first(harness(w, { ms: T0 + LOGIN_DELETE_LEASE_MS - 1 })(ghItem(K2)))).toEqual(refused(409, "login_delete_in_progress"));
      // リースの期限と同じ時刻は引き継げない（引き継ぐ件の条件は lease_until が今より前）
      expect(await first(harness(w, { ms: T0 + LOGIN_DELETE_LEASE_MS })(ghItem(K2)))).toEqual(refused(409, "login_delete_in_progress"));
      expect(cognitoCalls(w)).toEqual(calls);

      const takeoverAt = T0 + LOGIN_DELETE_LEASE_MS + 1;
      expect(await first(harness(w, { ms: takeoverAt })(ghItem(K3)))).toEqual(success);
      w.pool.recreate(GH.username, "acme-sub-g2");
      const after = cognitoCalls(w).length;
      expect(await first(harness(w, { ms: takeoverAt + 5_000 })(ghItem(K1)))).toEqual(refused(404, "not_found"));
      expect(cognitoCalls(w)).toHaveLength(after);

      expect(held.deliver(takeoverAt + 5_000)).toBe("rejected");
      expect(w.pool.subs.get(GH.username)).toBe("acme-sub-g2");
      expect(await done).toEqual(unavailable);
    });

    it("要求 1 のサインアウトが網で止まると、予約を残して 503 になり削除を送らない。引き継いで確定し利用者を作り直した後に届いた古いサインアウトは拒まれ、作り直した利用者のセッションが残る（条件 59）", async () => {
      const { w, done, held } = await stuckAt("globalSignOut");
      held.timeout();
      expect(await done).toEqual(unavailable);
      expect(w.pool.calls.some((c) => c.startsWith("deleteUser"))).toBe(false);
      expect(reservationOf(w)).toBeDefined();

      const takeoverAt = T0 + LOGIN_DELETE_LEASE_MS + 1;
      expect(await first(harness(w, { ms: takeoverAt })(ghItem(K2)))).toEqual(success);
      expect(w.pool.calls.filter((c) => c.startsWith("deleteUser"))).toHaveLength(1);

      w.pool.recreate(GH.username, "acme-sub-g2");
      expect(held.deliver(takeoverAt + 1_000)).toBe("rejected");
      expect(w.pool.signedOut.has("acme-sub-g2")).toBe(false);
      expect(w.pool.subs.get(GH.username)).toBe("acme-sub-g2");
    });

    it("要求 1 の時計が 360 秒遅れていても、止めた削除は署名の時刻から 5 分を過ぎているため拒まれ、作り直した利用者が残る（条件 60）", async () => {
      const slow: Run = { ms: T0 - 360_000 };
      const { w, held } = await stuckAt("deleteUser", { run: slow });
      held.timeout();
      // 予約の期限は要求 1 の時計で数える
      expect(Date.parse(String(reservationOf(w)?.["lease_until"]))).toBe(T0 - 360_000 + LOGIN_DELETE_LEASE_MS);
      const takeoverAt = T0 - 360_000 + LOGIN_DELETE_LEASE_MS + 1;
      expect(await first(harness(w, { ms: takeoverAt })(ghItem(K2)))).toEqual(success);
      w.pool.recreate(GH.username, "acme-sub-g2");
      expect(held.deliver(takeoverAt + 1_000)).toBe("rejected");
      expect(w.pool.subs.get(GH.username)).toBe("acme-sub-g2");
    });

    it("擬似の Cognito が削除を署名から 5 分の内に受け付け、処理の余裕の最後まで遅らせても、期限の後に引き継いだ要求 2 は削除を送らずに確定し、作り直した利用者は残る（条件 61）", async () => {
      const signedAt = T0 + FUNCTION_MS;
      const { w, held } = await stuckAt("deleteUser", { signedAt });
      held.timeout();
      // 受け付けは署名から 5 分の最後、処理の終わりはそこから処理の余裕の最後
      expect(held.deliver(signedAt + SIGNED_MAX_MS)).toBe("applied");
      const processed = signedAt + SIGNED_MAX_MS + PROCESSING_MS;
      expect(w.pool.subs.has(GH.username)).toBe(false);
      const takeoverAt = T0 + LOGIN_DELETE_LEASE_MS + 1;
      expect(takeoverAt).toBeGreaterThan(processed);

      const before = cognitoCalls(w).length;
      expect(await first(harness(w, { ms: takeoverAt })(ghItem(K2)))).toEqual(success);
      expect(cognitoCalls(w).slice(before)).toEqual([`getUser:${GH.username}`]);
      w.pool.recreate(GH.username, "acme-sub-g2");
      expect(w.pool.subs.get(GH.username)).toBe("acme-sub-g2");
    });

    it("要求 2 の時計が余裕（60 秒）だけ進んでいても、引き継げるのは要求 1 の削除の処理が終わった後で、61 秒進むと終わる前に引き継げてしまう（条件 62）", async () => {
      const signedAt = T0 + FUNCTION_MS;
      const processed = signedAt + SIGNED_MAX_MS + PROCESSING_MS;
      // リースの長さは、関数のタイムアウト・5 分・処理の余裕・時計のずれの余裕の和
      expect(T0 + LOGIN_DELETE_LEASE_MS).toBe(processed + SKEW_MS);

      const ok = await stuckAt("deleteUser", { signedAt });
      ok.held.timeout();
      ok.held.deliver(signedAt + SIGNED_MAX_MS);
      // 処理の終わる 1 ミリ秒前（実時間）は、時計が 60 秒進んでいても引き継げない
      expect(await first(harness(ok.w, { ms: processed - 1 + SKEW_MS })(ghItem(K2)))).toEqual(refused(409, "login_delete_in_progress"));
      expect(await first(harness(ok.w, { ms: processed + 1 + SKEW_MS })(ghItem(K3)))).toEqual(success);

      // 61 秒進んだ時計は、処理の終わる前に引き継いでしまう（余裕が 60 秒でなければならない根拠）
      const early = await stuckAt("deleteUser", { signedAt });
      early.held.timeout();
      expect(await first(harness(early.w, { ms: processed - 500 + SKEW_MS + 1_000 })(ghItem(K2)))).toEqual(success);
    });

    it("確定のトランザクションが利用者の行の version の不一致で外れると、dispatch が同じ attemptId で呼び直し、期限の前でもリースを延ばし、Cognito を再び呼ばずに確定して予約を消す（条件 63）", async () => {
      const w = await world();
      w.pool.onApply("deleteUser", () => patch(w.table, userKeyOf(w.userId), { version: 2 }));
      const seen: string[] = [];
      const wrap = (inner: Handler): Handler => async (item, ctx) => {
        seen.push(ctx.attemptId);
        return inner(item, ctx);
      };
      expect(await first(harness(w, { ms: T0 }, { wrap })(ghItem(K1)))).toEqual(success);
      expect(seen).toHaveLength(2);
      expect(seen[1]).toBe(seen[0]);
      expect(w.pool.calls).toEqual([`getUser:${GH.username}`, `globalSignOut:${GH.username}`, `deleteUser:${GH.username}`, `getUser:${GH.username}`]);
      const reserving = w.table.transactions.filter((t) => t.some((i) => i.key.sk === "LOGIN_DELETE" && i.op === "put"));
      expect(reserving).toHaveLength(2);
      expect(JSON.stringify(reserving[1]?.[0]?.condition)).toContain("attempt_id");
      expect(reservationOf(w)).toBeUndefined();
      expect(ghLoginOf(w)).toBeUndefined();
      expect(w.table.row("users", userKeyOf(w.userId))).toMatchObject({ login_count: 1 });
    });

    it("要求 1 を Cognito の呼び出しの途中で止め、時計をリースの期限より先へ進めても、別のログインの連携の解除は 409 login_delete_in_progress で、その利用者は消えない（条件 64）", async () => {
      const { w, held } = await stuckAt("globalSignOut");
      held.timeout();
      const calls = cognitoCalls(w);
      expect(await first(harness(w, { ms: T0 + LOGIN_DELETE_LEASE_MS + 600_000 })(googleItem(K2)))).toEqual(refused(409, "login_delete_in_progress"));
      expect(cognitoCalls(w)).toEqual(calls);
      expect(w.pool.subs.get(GOOGLE.username)).toBe(GOOGLE.sub);
    });

    it("結果の照会（result_only）は予約を引き継がず、連携の解除を再開しない（条件 65 の API の側）", async () => {
      const { w, held } = await stuckAt("globalSignOut");
      held.timeout();
      const before = { reservation: reservationOf(w), calls: cognitoCalls(w) };
      const result = await first(harness(w, { ms: T0 + LOGIN_DELETE_LEASE_MS + 1 })(ghItem(K1, { result_only: true })));
      expect(result).toEqual(refused(409, "result_unknown"));
      expect(reservationOf(w)).toEqual(before.reservation);
      expect(cognitoCalls(w)).toEqual(before.calls);
    });

    it("自分のログインの連携を解除する要求が予約を取れずに 409 login_delete_in_progress を受けた後は、相手の予約が消えても同じ冪等キーで保存済みの 409 が返る（条件 66）", async () => {
      const w = await world();
      seedLease(w.table, w.userId, { attempt_id: OTHER_ATTEMPT, lease_key: K3, lease_until: new Date(NOW + 60_000).toISOString() });
      expect(await first(harness(w, { ms: T0 })(googleItem(K1)))).toEqual(refused(409, "login_delete_in_progress"));
      expect(cognitoCalls(w)).toEqual([]);

      w.table.remove("users", deleteKey(w.userId));
      expect(await first(harness(w, { ms: T0 + 60_000 })(googleItem(K1)))).toEqual(refused(409, "login_delete_in_progress"));
      expect(cognitoCalls(w)).toEqual([]);
      expect(w.table.row("users", bindingKey(GOOGLE.sub))).toBeDefined();
    });
  });
});
