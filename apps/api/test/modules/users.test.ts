import { createHash } from "node:crypto";
import { readRow, writeRow } from "@nd-factory/contracts/row-codec";
import { itemFingerprintOf } from "@nd-factory/contracts/request-body";
import { loginDeleteCodec, loginLinkCodec, sessionRevocationCodec, userCodec } from "@nd-factory/contracts/rows/users";
import { ACCESS_TOKEN_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import {
  authenticate,
  SESSION_DELETE_EXPIRED_GRACE_MS,
  SESSION_REVOKED_KEEP_MS,
  type AuthDeps,
  type CognitoAdmin,
  type CognitoAdminUser,
  type CognitoLogin,
  type Principal,
} from "@nd-factory/core/auth";
import type { LinkExpectation, LinkVerdict } from "@nd-factory/core/auth/verify-login-link";
import { createClock } from "@nd-factory/core/clock";
import { writeAtomically, type TransactItem } from "@nd-factory/core/conditional-write";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it, vi } from "vitest";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import type { UserModuleConfig, UserModuleDeps } from "../../src/modules/users/index.ts";
import { createAuthReaders } from "../../src/modules/users/readers.ts";
import { loginLinksCreateHandler, loginsCreateHandler, LOGIN_LINK_TTL_MS } from "../../src/modules/users/link.ts";
import { usersGetHandler, usersUpdateHandler } from "../../src/modules/users/profile.ts";
import { sessionsCreateHandler, sessionsDeleteHandler } from "../../src/modules/users/sessions.ts";
import { buildFirstSignin, buildLink, buildRelink, type Loaded, type RelinkRead } from "../../src/modules/users/writes.ts";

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

const create = (table: FakeTable, principal: Principal) => sessionsCreateHandler(deps)({ idempotency_key: UUID_A }, ctxOf(table, principal));
const commit = (table: FakeTable, writes: readonly TransactItem[]) => writeAtomically(table.db, writes);
const userIdOf = (out: { result: unknown }) => (out.result as { item: { user_id: Id<"usr"> } }).item.user_id;
const STATE_MISMATCH = { ok: false, status: 409, reason: "state_mismatch" };

// 初回のサインインを確定させた表
async function signedIn(over: Partial<CognitoLogin> = {}): Promise<{ table: FakeTable; userId: Id<"usr"> }> {
  const table = fakeTable();
  const out = await sessionsCreateHandler(deps)({ idempotency_key: UUID_A }, newcomer(table, login(over)));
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
    expect(out.writes).toHaveLength(1);
    expect(out.writes[0]).toMatchObject({ table: "users", op: "put", condition: { kind: "not_exists", path: "pk" } });
    expect(out.writes[0]?.item).toMatchObject({ cognito_sub: "acme-sub-a", session_id: "acme-jti-a", revoked_at: NOW_ISO, expire_at: Math.floor((NOW + SESSION_REVOKED_KEEP_MS) / 1000) });
    expect(out.writes[0]?.key).toEqual({ pk: "COGNITO#acme-sub-a", sk: "REVOKED#acme-jti-a" });
    expect((await commit(table, out.writes)).ok).toBe(true);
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
    const revocation = await readers.sessionRevocation("acme-sub-a", "acme-jti-a");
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

  it("sessionRevocation: 取り消しの行を返す。行があれば expire_at を過ぎていても返し、無ければ null", async () => {
    const table = fakeTable();
    table.seed("users", writeRow(sessionRevocationCodec, { schema_version: 1, incarnation: INC, cognito_sub: "acme-sub-a", session_id: "acme-jti-a", revoked_at: NOW_ISO, expire_at: 1_000_000_000 }));
    const readers = createAuthReaders(table.db, noCognito, IDPS);
    expect(await readers.sessionRevocation("acme-sub-a", "acme-jti-a")).toEqual({ revokedAt: NOW_ISO });
    expect(await readers.sessionRevocation("acme-sub-a", "acme-jti-other")).toBeNull();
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
    await expect(createAuthReaders(table.db, noCognito, IDPS).sessionRevocation("s", "j")).rejects.toThrow();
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
      signingKey: null,
      webhookSecret: null,
      readers: { ...createAuthReaders(table.db, admin, IDPS), delegation: async () => null, machine: async () => null, lane: async () => null },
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
