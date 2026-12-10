import { writeRow } from "@nd-factory/contracts/row-codec";
import { loginDeleteCodec, sessionRevocationCodec } from "@nd-factory/contracts/rows/users";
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
import { createClock } from "@nd-factory/core/clock";
import { writeAtomically, type TransactItem } from "@nd-factory/core/conditional-write";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import type { UserModuleConfig, UserModuleDeps } from "../../src/modules/users/index.ts";
import { createAuthReaders } from "../../src/modules/users/readers.ts";
import { sessionsCreateHandler, sessionsDeleteHandler } from "../../src/modules/users/sessions.ts";
import { buildFirstSignin, buildRelink, type Loaded, type RelinkRead } from "../../src/modules/users/writes.ts";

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
  loginPrompt: null,
};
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
const deps: UserModuleDeps = { cognito: noCognito, clock, config: CONFIG };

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
