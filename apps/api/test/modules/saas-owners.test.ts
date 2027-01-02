import { OPERATIONS } from "@nd-factory/contracts/operations";
import { readRow, writeRow } from "@nd-factory/contracts/row-codec";
import { type AuditRow, auditCodec, SAAS_AUDIT_PK } from "@nd-factory/contracts/rows/audit";
import { machineCodec, type MachineRow, sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import { OWNERS_PK, saasOwnerCodec, saasOwnerMarkCodec } from "@nd-factory/contracts/rows/saas";
import { TABLES } from "@nd-factory/contracts/tables";
import { cognitoSubjectCodec, loginCodec, userCodec } from "@nd-factory/contracts/rows/users";
import type { AuthSetup, CognitoAdmin, Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import { newMigrateId, type Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import type { Context } from "aws-lambda";
import { describe, expect, it, vi } from "vitest";
import type * as FlagDefinitionsModule from "../../../../packages/contracts/src/feature-flags.generated.ts";
import { fakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { createMigrateHandler, migrateSaas, startEventOf } from "../../src/entries/migrate.ts";
import { createSaasHandlers, featureFlagsOf, firstSaasOwnerAtSignin, releaseSaasOwnerOf, saasAdminOf } from "../../src/modules/saas/index.ts";
import { releaseSeatsOf } from "../../src/modules/teams/delete.ts";
import { createUserHandlers, type UserModuleDeps } from "../../src/modules/users/index.ts";

// 先に要るトグル（requires）を持つ定義は今は無いので、仕組みを確かめるために、定義の 1 つに足す
vi.mock("../../../../packages/contracts/src/feature-flags.generated.ts", async (importOriginal) => {
  const { FLAG_DEFINITIONS } = await importOriginal<typeof FlagDefinitionsModule>();
  return { FLAG_DEFINITIONS: { ...FLAG_DEFINITIONS, "guide.beginner_mode": { ...FLAG_DEFINITIONS["guide.beginner_mode"], requires: "guide.safety_check" } } };
});

// SaaS オーナー（docs/nd-factory/feature-toggles.md の「SaaS オーナー」「権限と記録」）。dispatch（認可・組み直し・要求元の照らし・記録）と
// 本物の SaaS 管理と利用者のハンドラー、導入の時の移行を、偽の表の上でつなぐ

const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const MIGRATE_ID = "0b6e3c2a-5d4f-4a1b-9c8d-7e6f5a4b3c2d";
const usr = (n: number) => `usr_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as Id<"usr">;
const [A, B, C] = [usr(1), usr(2), usr(3)] as const;
const key = (n: number) => `0193a1b2-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

const human = (userId: Id<"usr">): Principal => ({ kind: "human", userId, cognitoSub: `sub-${userId}`, sessionId: `jti-${userId}`, boundAuthTime: AT, authTime: 1 });
// 委任の範囲のプロジェクトは、SaaS 管理の操作の認可に関わらない
const delegation = (userId: Id<"usr">): Principal => ({
  kind: "delegation",
  userId,
  delegationId: "dlg_01890a5d-ac96-774b-bcce-000000000009" as Id<"dlg">,
  scope: { projectIds: ["prj_01890a5d-ac96-774b-bcce-000000000001" as Id<"prj">], operations: "manage" },
  clientName: "acme-agent",
});
const newcomer = (n: number): Principal => ({
  kind: "newcomer",
  login: { cognitoSub: `acme-sub-${n}`, username: `google_acme-sub-${n}`, sessionId: `jti-new-${n}`, idp: "google", subject: `acme-google-${n}`, authTime: 1_765_000_000 + n, accountLabel: null, emailVerified: true },
});

type Result = { ok: boolean; status?: number; reason?: string; item?: Record<string, unknown>; items?: Record<string, unknown>[] };

function world() {
  const table = fakeTable();
  const clock = createClock(() => Date.parse("2026-12-10T03:04:05.000Z"));
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => undefined);
  // db-saas への次の確定の直前に 1 回だけ差し込む処理（並んだ要求を、確定の直前に割り込ませる）
  let beforeCommit: (() => Promise<unknown>) | null = null;
  // 要求を処理する関数（api-fn）の権限に Scan は無い。サインインの処理が表を走査したら、本物と同じく断る
  const denyScan = { on: false };
  const db: Db = {
    ...table.db,
    async scan(name, opts) {
      if (denyScan.on) throw Object.assign(new Error("not authorized to perform: dynamodb:Scan"), { name: "AccessDeniedException" });
      return table.db.scan(name, opts);
    },
    async transactWrite(items) {
      const hook = beforeCommit;
      if (hook !== null && items.some((i) => i.table === "saas")) {
        beforeCommit = null;
        await hook();
      }
      return table.db.transactWrite(items);
    },
  };
  const users: UserModuleDeps = {
    cognito: {} as CognitoAdmin,
    clock,
    config: {} as UserModuleDeps["config"],
    link: {} as UserModuleDeps["link"],
    releaseSeats: releaseSeatsOf,
    saasOwners: { first: firstSaasOwnerAtSignin, release: releaseSaasOwnerOf, admin: (d, userId) => saasAdminOf(d, userId, "development") },
  };
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: { ...createUserHandlers(users), ...createSaasHandlers(featureFlagsOf(db, clock, log), async () => []) },
    scope: createApiScope(db),
    auth: {} as AuthSetup,
    db,
    clock,
    log,
  };
  let keys = 0;
  const call = async (principal: Principal, operation: string, item: object = {}): Promise<Result> => {
    const op = OPERATIONS.find((o) => o.name === operation);
    const body = op?.idempotencyKey === true ? { idempotency_key: key((keys += 1)), ...item } : item;
    denyScan.on = true;
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal, items: [body], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    denyScan.on = false;
    return (result.kind === "items" ? result.items[0] : result) as Result;
  };
  // サインインの済んだ利用者（作った時刻を指せる）
  const user = (userId: Id<"usr">, createdAt = AT) => {
    table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: userId, login_count: 1, display_name: `name-${userId.slice(-1)}`, created_at: createdAt }));
    table.seed("users", writeRow(cognitoSubjectCodec, { schema_version: 1, version: 1, incarnation: INC, cognito_sub: `sub-${userId}`, cognito_username: `google_${userId}`, idp: "google", subject: userId, user_id: userId, bound_auth_time: AT }));
  };
  // 既に付いた SaaS オーナー
  const owners = (...userIds: Id<"usr">[]) => {
    table.seed("saas", writeRow(saasOwnerMarkCodec, { schema_version: 1, version: 1, incarnation: INC, owners: userIds.length, assigned_at: AT }));
    for (const userId of userIds) table.seed("saas", writeRow(saasOwnerCodec, { schema_version: 1, incarnation: INC, user_id: userId, added_at: AT }));
  };
  const ownerIds = () => table.rows("saas").filter((r) => String(r["sk"]).startsWith("OWNER#")).map((r) => r["user_id"]).sort();
  const markOwners = () => table.rows("saas").find((r) => r["pk"] === OWNERS_PK && r["sk"] === "MARK")?.["owners"];
  const saasRecords = () =>
    table
      .rows("audit")
      .filter((r) => r["pk"] === SAAS_AUDIT_PK)
      .map((raw) => {
        const read = readRow(auditCodec, raw);
        if (!read.ok) throw new Error(read.reason);
        return read.row;
      });
  const createdUsers = () => table.rows("users").filter((r) => r["sk"] === "USER").map((r) => r["user_id"]);
  return { table, db, clock, log, call, user, owners, ownerIds, markOwners, saasRecords, createdUsers, raceWith: (hook: () => Promise<unknown>) => (beforeCommit = hook) };
}

const migrate = (w: ReturnType<typeof world>) => migrateSaas({ db: w.db, clock: w.clock, log: w.log, remainingMs: () => 60_000, tables: TABLES }, MIGRATE_ID);

describe("最初の SaaS オーナー", () => {
  it("利用者の居ない環境で移行が開けた後、最初に作られた利用者に付き、2 人目には付かない。記録は区切り SAAS に、作った利用者の人の主体で残る", async () => {
    const w = world();
    await migrate(w);
    const first = await w.call(newcomer(1), "sessions.create", { start_new: true });
    const second = await w.call(newcomer(2), "sessions.create", { start_new: true });
    expect([first.ok, second.ok]).toEqual([true, true]);
    expect(w.ownerIds()).toEqual([first.item?.["user_id"]]);
    expect(w.markOwners()).toBe(1);
    expect(w.saasRecords().map((r) => [r.actor.kind, r.actor.user_id, r.operation, r.saas])).toEqual([["human", first.item?.["user_id"], "sessions.create", [{ kind: "owner", user_id: first.item?.["user_id"], action: "add" }]]]);
  });

  it("同時に 2 人が初めてサインインしても、SaaS オーナーは 1 人だけに付き、2 人とも利用者になる", async () => {
    const w = world();
    await migrate(w);
    let raced: Result | undefined;
    // 1 人目の確定の直前に、2 人目のサインインが先に確定する
    w.raceWith(async () => (raced = await w.call(newcomer(2), "sessions.create", { start_new: true })));
    const first = await w.call(newcomer(1), "sessions.create", { start_new: true });
    expect([first.ok, raced?.ok]).toEqual([true, true]);
    expect(w.createdUsers()).toHaveLength(2);
    expect(w.ownerIds()).toEqual([raced?.item?.["user_id"]]);
    expect(w.markOwners()).toBe(1);
    expect(w.saasRecords()).toHaveLength(1);
  });

  it("移行をまだ流していない新しい環境では、表を走査せずに利用者だけを作り、後の移行が作った時刻の最も早い利用者に付ける", async () => {
    const w = world();
    const first = await w.call(newcomer(1), "sessions.create", { start_new: true });
    const second = await w.call(newcomer(2), "sessions.create", { start_new: true });
    expect([first.ok, second.ok]).toEqual([true, true]);
    expect(w.createdUsers()).toHaveLength(2);
    expect(w.ownerIds()).toEqual([]);
    expect(w.markOwners()).toBeUndefined();
    await migrate(w);
    expect(w.ownerIds()).toEqual([first.item?.["user_id"]]);
    expect(w.markOwners()).toBe(1);
  });
});

describe("導入の時の移行", () => {

  it("作った時刻の最も早い利用者に付け、2 回流しても結果が変わらず、記録に主体「移行」が 1 件だけ残る", async () => {
    const w = world();
    w.user(A, "2026-11-03T00:00:00.000Z");
    w.user(B, "2026-11-01T00:00:00.000Z");
    w.user(C, "2026-11-02T00:00:00.000Z");
    await migrate(w);
    const once = { owners: w.ownerIds(), mark: w.markOwners(), records: w.saasRecords() };
    await migrate(w);
    expect(once.owners).toEqual([B]);
    expect(once.mark).toBe(1);
    expect({ owners: w.ownerIds(), mark: w.markOwners(), records: w.saasRecords() }).toEqual(once);
    expect(w.saasRecords().map((r) => [r.actor.kind, r.channel, r.saas])).toEqual([["migration", "migration", [{ kind: "owner", user_id: B, action: "add" }]]]);
  });

  it("運用者が表の移しの関数を表の用途 saas で起こすと、移し終えた後に流れる", async () => {
    const w = world();
    w.user(A, "2026-11-03T00:00:00.000Z");
    w.user(B, "2026-11-01T00:00:00.000Z");
    const handler = createMigrateHandler({ db: w.db, clock: w.clock, log: w.log, tables: TABLES, stableReads: Number.POSITIVE_INFINITY, reinvoke: async () => undefined });
    await handler({ purpose: "saas", migrate_id: MIGRATE_ID, cursor: null, refused: 0, refusedByReason: {} }, { getRemainingTimeInMillis: () => 60_000 } as Context);
    expect(w.ownerIds()).toEqual([B]);
  });

  it("スケジュールが起こすと、運用者が起こさなくても流れ、次の回は何も変えない（#2127）", async () => {
    const w = world();
    w.user(A, "2026-11-03T00:00:00.000Z");
    w.user(B, "2026-11-01T00:00:00.000Z");
    const handler = createMigrateHandler({ db: w.db, clock: w.clock, log: w.log, tables: TABLES, stableReads: Number.POSITIVE_INFINITY, reinvoke: async () => undefined });
    const run = () => handler(startEventOf({ scheduled: "saas" }, newMigrateId), { getRemainingTimeInMillis: () => 60_000 } as Context);
    await run();
    expect(w.ownerIds()).toEqual([B]);
    const records = w.saasRecords();
    expect(records).toHaveLength(1);
    await run();
    expect(w.ownerIds()).toEqual([B]);
    expect(w.saasRecords()).toEqual(records);
  });

  it("すでに SaaS オーナーが付いた環境では何もしない", async () => {
    const w = world();
    w.user(A, "2026-11-03T00:00:00.000Z");
    w.user(B, "2026-11-01T00:00:00.000Z");
    w.owners(A);
    await migrate(w);
    expect(w.ownerIds()).toEqual([A]);
    expect(w.saasRecords()).toEqual([]);
  });

  it("利用者の居る環境で移行より先に初めてサインインした人は SaaS オーナーにならず、後の移行が最も早い利用者に付ける", async () => {
    const w = world();
    w.user(A, "2026-11-03T00:00:00.000Z");
    w.user(B, "2026-11-01T00:00:00.000Z");
    const early = await w.call(newcomer(1), "sessions.create", { start_new: true });
    expect(early.ok).toBe(true);
    expect(w.ownerIds()).toEqual([]);
    expect(w.markOwners()).toBeUndefined();
    expect(w.saasRecords()).toEqual([]);
    await migrate(w);
    expect(w.ownerIds()).toEqual([B]);
  });

  it("利用者の居ない環境では数 0 の印の行だけを書いて開け、後の初めてのサインインが最初の SaaS オーナーになる。2 回流しても変わらない", async () => {
    const w = world();
    await migrate(w);
    await migrate(w);
    expect(w.ownerIds()).toEqual([]);
    expect(w.markOwners()).toBe(0);
    expect(w.saasRecords()).toEqual([]);
    const first = await w.call(newcomer(1), "sessions.create", { start_new: true });
    expect(w.ownerIds()).toEqual([first.item?.["user_id"]]);
  });
});

describe("SaaS オーナーを足す・外す", () => {
  it("SaaS オーナーはほかの利用者を足して外せ、一覧と記録に出る", async () => {
    const w = world();
    [A, B].forEach((u) => w.user(u));
    w.owners(A);
    expect(await w.call(human(A), "saas_owners.add", { user_id: B })).toEqual({ ok: true, item: { user_id: B } });
    expect(w.ownerIds()).toEqual([A, B]);
    expect(w.markOwners()).toBe(2);
    const listed = await w.call(human(A), "saas_owners.list");
    expect(listed.items?.map((o) => [o["user_id"], o["display_name"]])).toEqual([
      [A, "name-1"],
      [B, "name-2"],
    ]);
    expect(await w.call(human(A), "saas_owners.add", { user_id: B })).toEqual({ ok: false, status: 409, reason: "already_saas_owner" });
    expect(await w.call(human(B), "saas_owners.remove", { user_id: A })).toEqual({ ok: true, item: { user_id: A } });
    expect(w.ownerIds()).toEqual([B]);
    expect(w.markOwners()).toBe(1);
    const records = await w.call(human(B), "saas_audit_records.list");
    expect(records.items?.map((r) => [r["operation"], r["changes"]])).toEqual([
      ["saas_owners.remove", [{ kind: "owner", user_id: A, display_name: "name-1", action: "remove" }]],
      ["saas_owners.add", [{ kind: "owner", user_id: B, display_name: "name-2", action: "add" }]],
    ]);
  });

  it("ミッションのセッションの AI の記録は、利用者とセッションの番号を返し、番号を引けない行も返す", async () => {
    const w = world();
    w.user(A);
    w.owners(A);
    const id = (kind: string, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}`;
    const base = { schema_version: 1, version: 1, incarnation: INC } as const;
    w.table.seed("local", writeRow(machineCodec, { ...base, user_id: A, machine_id: id("mch", 1), name: "acme-pc", fingerprint: "fp", token_sha256: { current: "a".repeat(64), retired: [] }, recent_jtis: [], state: "online", created_at: AT, last_heartbeat_at: AT } as MachineRow));
    w.table.seed("local", writeRow(sessionContainerCodec, { ...base, machine_id: id("mch", 1), session_id: id("ses", 1), project_id: id("prj", 1), team_id: id("team", 1), repository: "acme/web", branch: null, short_id: 12, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT }));
    for (const n of [1, 2])
      w.table.seed("audit", writeRow(auditCodec, { schema_version: 1, audit_id: id("aud", n), request_id: "req-0", at: AT, actor: { kind: "mission", user_id: A, session_id: id("ses", n) }, channel: "mcp", operation: "saas_owners.add", target_ids: [], item_index: 0, saas: [{ kind: "owner", user_id: B, action: "add" }], result: { outcome: "ok", status: 200, reasons: [] }, expire_at: 1_900_000_000 }));
    const { items } = await w.call(human(A), "saas_audit_records.list");
    const actor = { kind: "mission", user_id: A, display_name: "name-1" };
    expect(items?.map((r) => r["actor"])).toEqual([{ ...actor, session_short_id: null }, { ...actor, session_short_id: 12 }]);
  });

  it("件数にまとめた行は件数を返し、件数の無い行は件数の項目を持たない（#3342）", async () => {
    const w = world();
    w.user(A);
    w.owners(A);
    const row = { schema_version: 1, request_id: "req-0", at: AT, actor: { kind: "human", user_id: A }, channel: "screen", operation: "saas_owners.add", target_ids: [], saas: [{ kind: "owner", user_id: A, action: "add" }], result: { outcome: "ok", status: 200, reasons: [] }, expire_at: 1_900_000_000 };
    for (const [n, more] of [[1, {}], [2, { count: 60 }]] as const) w.table.seed("audit", writeRow(auditCodec, { ...row, audit_id: `aud_${key(n)}`, ...more } as AuditRow));
    const { items } = await w.call(human(A), "saas_audit_records.list");
    expect(items?.map((r) => r["count"])).toEqual([60, undefined]);
    expect(items?.[1]).not.toHaveProperty("count");
  });

  it("居ない利用者は足せない（404）", async () => {
    const w = world();
    w.user(A);
    w.owners(A);
    expect(await w.call(human(A), "saas_owners.add", { user_id: C })).toEqual({ ok: false, status: 404, reason: "not_found" });
  });

  it("最後の 1 人は自分を外せず、退会もできない（409 last_saas_owner）", async () => {
    const w = world();
    w.user(A);
    w.owners(A);
    expect(await w.call(human(A), "saas_owners.remove", { user_id: A })).toEqual({ ok: false, status: 409, reason: "last_saas_owner" });
    expect(await w.call(human(A), "users.delete", { version: 1 })).toEqual({ ok: false, status: 409, reason: "last_saas_owner" });
    expect(w.ownerIds()).toEqual([A]);
    expect(w.createdUsers()).toEqual([A]);
  });

  it("ほかに SaaS オーナーが居れば退会でき、SaaS オーナーの行も外れる", async () => {
    const w = world();
    [A, B].forEach((u) => w.user(u));
    w.owners(A, B);
    expect(await w.call(human(A), "users.delete", { version: 1 })).toEqual({ ok: true, item: { user_id: A } });
    expect(w.ownerIds()).toEqual([B]);
    expect(w.markOwners()).toBe(1);
  });

  it("2 人が同時に互いを外し合っても、SaaS オーナーは 0 人にならない", async () => {
    const w = world();
    [A, B].forEach((u) => w.user(u));
    w.owners(A, B);
    let raced: Result | undefined;
    // A の確定の直前に、B が A を外して先に確定する
    w.raceWith(async () => (raced = await w.call(human(B), "saas_owners.remove", { user_id: A })));
    const mine = await w.call(human(A), "saas_owners.remove", { user_id: B });
    expect(raced).toEqual({ ok: true, item: { user_id: A } });
    // A は外されたので、組み直しで SaaS オーナーでない人として断られる
    expect(mine).toEqual({ ok: false, status: 404, reason: "not_found" });
    expect(w.ownerIds()).toEqual([B]);
    expect(w.markOwners()).toBe(1);
  });

  it("2 人が同時に自分を外しても、1 人は残る", async () => {
    const w = world();
    [A, B].forEach((u) => w.user(u));
    w.owners(A, B);
    let raced: Result | undefined;
    w.raceWith(async () => (raced = await w.call(human(B), "saas_owners.remove", { user_id: B })));
    const mine = await w.call(human(A), "saas_owners.remove", { user_id: A });
    expect(raced).toEqual({ ok: true, item: { user_id: B } });
    expect(mine).toEqual({ ok: false, status: 409, reason: "last_saas_owner" });
    expect(w.ownerIds()).toEqual([A]);
    expect(w.markOwners()).toBe(1);
  });
});

describe("利用者を指す（SaaS 管理ページ）", () => {
  // ログインの組。索引にはログインの組と同じ値を載せる（索引の写しは setIndex で別に置く）
  const login = (w: ReturnType<typeof world>, userId: Id<"usr">, email: string, verified: boolean) => {
    const row = writeRow(loginCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: userId, idp: "google", subject: `g-${userId}`, cognito_sub: `sub-${userId}`, bound_auth_time: AT, linked_at: AT, account_label: email, email_verified: verified });
    w.table.seed("users", row);
    return row;
  };

  it("ID か確認済みのメールアドレスの完全一致で 1 人を引き、当たらなければ 404 not_found", async () => {
    const w = world();
    [A, B, C].forEach((u) => w.user(u));
    w.owners(A);
    const rows = [login(w, B, "ops@example.com", true), login(w, C, "dev@example.com", false)];
    w.table.setIndex("users", "account-labels", rows);
    expect(await w.call(human(A), "saas_users.get", { user_id: B })).toEqual({ ok: true, item: { user_id: B, display_name: "name-2" } });
    expect(await w.call(human(A), "saas_users.get", { email: "ops@example.com" })).toEqual({ ok: true, item: { user_id: B, display_name: "name-2" } });
    // 大文字小文字は契約が揃える
    expect(await w.call(human(A), "saas_users.get", { email: "OPS@example.com" })).toEqual({ ok: true, item: { user_id: B, display_name: "name-2" } });
    const notFound = { ok: false, status: 404, reason: "not_found" };
    // 確認済みでないアドレス・前方一致・居ない ID は当たらない
    expect(await w.call(human(A), "saas_users.get", { email: "dev@example.com" })).toEqual(notFound);
    expect(await w.call(human(A), "saas_users.get", { email: "ops@example.co" })).toEqual(notFound);
    expect(await w.call(human(A), "saas_users.get", { user_id: usr(9) })).toEqual(notFound);
  });

  it("索引が古くても本体で確かめ、同じアドレスを 2 人が持てばどちらとも決めない", async () => {
    const w = world();
    [A, B, C].forEach((u) => w.user(u));
    w.owners(A);
    const b = login(w, B, "ops@example.com", true);
    // 索引には残るが、本体ではアドレスが変わった
    w.table.setIndex("users", "account-labels", [{ ...b, user_id: C, pk: `USER#${C}` }]);
    login(w, C, "other@example.com", true);
    expect(await w.call(human(A), "saas_users.get", { email: "ops@example.com" })).toEqual({ ok: false, status: 404, reason: "not_found" });
    const c = login(w, C, "ops@example.com", true);
    w.table.setIndex("users", "account-labels", [b, c]);
    expect(await w.call(human(A), "saas_users.get", { email: "ops@example.com" })).toEqual({ ok: false, status: 404, reason: "not_found" });
  });

  it("SaaS オーナーでない人には 404 を返す", async () => {
    const w = world();
    [A, B].forEach((u) => w.user(u));
    w.owners(A);
    expect(await w.call(human(B), "saas_users.get", { user_id: A })).toEqual({ ok: false, status: 404, reason: "not_found" });
  });

  it("users.get は SaaS オーナーにだけ環境の種類を返し、ほかの人には項目ごと出さない", async () => {
    const w = world();
    [A, B].forEach((u) => w.user(u));
    w.owners(A);
    // users.get はログインの組を 1 つ以上持つ利用者を読む
    login(w, A, "ops@example.com", true);
    login(w, B, "dev@example.com", true);
    expect((await w.call(human(A), "users.get")).item?.["saas_admin"]).toEqual({ environment_kind: "development" });
    const other = await w.call(human(B), "users.get");
    expect(other.ok).toBe(true);
    expect(other).not.toHaveProperty("item.saas_admin");
  });
});

describe("SaaS 管理の認可", () => {
  const READS: [string, object][] = [
    ["saas_flags.list", {}],
    ["saas_owners.list", {}],
    ["saas_audit_records.list", {}],
  ];
  const WRITES: [string, object][] = [
    ["saas_flags.update", { name: "notice.web_push", level: "global", value: "on", version: null }],
    ["saas_owners.add", { user_id: C }],
    ["saas_owners.remove", { user_id: A }],
  ];

  it.each([...READS, ...WRITES])("SaaS オーナーでない人の %s は 404 not_found で、何も変えない", async (operation, item) => {
    const w = world();
    [A, B, C].forEach((u) => w.user(u));
    w.owners(A);
    const before = w.table.rows("saas");
    expect(await w.call(human(B), operation, item)).toEqual({ ok: false, status: 404, reason: "not_found" });
    expect(w.table.rows("saas")).toEqual(before);
  });

  it.each(READS)("SaaS オーナーの委任は %s を読める", async (operation, item) => {
    const w = world();
    w.user(A);
    w.owners(A);
    expect((await w.call(delegation(A), operation, item)).ok).toBe(true);
  });

  it.each(WRITES)("SaaS オーナーの委任からは %s を呼べない（403 human_only）", async (operation, item) => {
    const w = world();
    [A, C].forEach((u) => w.user(u));
    w.owners(A);
    const before = w.table.rows("saas");
    const result = (await w.call(delegation(A), operation, item)) as unknown as { status: number; reason: string };
    expect([result.status, result.reason]).toEqual([403, "human_only"]);
    expect(w.table.rows("saas")).toEqual(before);
  });

  it.each([
    ["saas_flags.update", { name: "notice.web_push", level: "global", value: "on", version: null }],
    ["saas_owners.add", { user_id: C }],
  ] as [string, object][])("確定の直前に外された人の %s は通さず（404）、何も変えない", async (operation, item) => {
    const w = world();
    [A, B, C].forEach((u) => w.user(u));
    w.owners(A, B);
    // A の確定の直前に、B が A を外す
    w.raceWith(() => w.call(human(B), "saas_owners.remove", { user_id: A }));
    expect(await w.call(human(A), operation, item)).toEqual({ ok: false, status: 404, reason: "not_found" });
    expect(w.ownerIds()).toEqual([B]);
    expect(w.table.rows("saas").filter((r) => r["pk"] === "FLAGS")).toEqual([]);
  });
});

describe("フラグの値を変える", () => {
  it("全体と利用者の段を足し・変え・外し、読んだ版が違えば 409、変更は前と後の値で記録に残る", async () => {
    const w = world();
    [A, B].forEach((u) => w.user(u));
    w.owners(A);
    expect(await w.call(human(A), "saas_flags.update", { name: "notice.web_push", level: "global", value: "on", version: null })).toEqual({ ok: true, item: { name: "notice.web_push", level: "global", on: true, version: 1 } });
    expect(await w.call(human(A), "saas_flags.update", { name: "notice.web_push", level: "global", value: "off", version: 2 })).toEqual({ ok: false, status: 409, reason: "version_mismatch" });
    expect(await w.call(human(A), "saas_flags.update", { name: "notice.web_push", level: "global", value: "off", version: 1 })).toEqual({ ok: true, item: { name: "notice.web_push", level: "global", on: false, version: 2 } });
    expect((await w.call(human(A), "saas_flags.update", { name: "notice.slack", level: "user", user_id: B, value: "on", version: null })).ok).toBe(true);
    const listed = await w.call(human(A), "saas_flags.list");
    expect(listed.items).toEqual([
      { name: "notice.web_push", kind: "ops", remove_by: null, global: { on: false, version: 2 }, users: [] },
      { name: "notice.slack", kind: "ops", remove_by: null, global: null, users: [{ user_id: B, display_name: "name-2", on: true, version: 1 }] },
      { name: "onboarding", kind: "release", remove_by: "2027-03-21", global: null, users: [] },
      { name: "mission_scenarios", kind: "release", remove_by: "2027-03-23", global: null, users: [] },
      { name: "local_browser", kind: "release", remove_by: "2027-03-23", global: null, users: [] },
      { name: "session_move", kind: "release", remove_by: "2027-03-24", global: null, users: [] },
      { name: "context_extension", kind: "release", remove_by: "2027-03-24", global: null, users: [] },
      { name: "element_pick", kind: "release", remove_by: "2027-03-25", global: null, users: [] },
      { name: "mission_token", kind: "release", remove_by: "2027-03-25", global: null, users: [] },
      { name: "connectors", kind: "release", remove_by: "2027-03-25", global: null, users: [] },
      { name: "connectors.notion", kind: "ops", remove_by: null, global: null, users: [] },
      { name: "acceptance_tests", kind: "release", remove_by: "2027-03-26", global: null, users: [] },
      { name: "message_history", kind: "release", remove_by: "2027-03-27", global: null, users: [] },
      { name: "terminal_panel", kind: "release", remove_by: "2027-03-27", global: null, users: [] },
      { name: "local_environment", kind: "release", remove_by: "2027-03-27", global: null, users: [] },
      { name: "machine_detach", kind: "release", remove_by: "2027-03-27", global: null, users: [] },
      { name: "plugins", kind: "release", remove_by: "2027-03-27", global: null, users: [] },
      { name: "session_pause", kind: "release", remove_by: "2027-03-27", global: null, users: [] },
      { name: "problem_report", kind: "release", remove_by: "2027-03-27", global: null, users: [] },
      { name: "guide.safety_check", kind: "release", remove_by: "2027-03-28", global: null, users: [] },
      { name: "guide.beginner_mode", kind: "release", remove_by: "2027-03-28", global: null, users: [] },
      { name: "self_diagnosis", kind: "release", remove_by: "2027-03-28", global: null, users: [] },
      { name: "pc_diagnosis_guide", kind: "release", remove_by: "2027-03-28", global: null, users: [] },
      { name: "account_groups", kind: "release", remove_by: "2027-03-28", global: null, users: [] },
      { name: "stopped_session_reading", kind: "release", remove_by: "2027-03-28", global: null, users: [] },
      { name: "mfa", kind: "release", remove_by: "2027-03-30", global: null, users: [] },
      { name: "mfa_phone", kind: "release", remove_by: "2027-04-02", global: null, users: [] },
      { name: "change_marks", kind: "release", remove_by: "2027-03-30", global: null, users: [] },
      { name: "connectors.figma", kind: "ops", remove_by: null, global: null, users: [] },
      { name: "connectors.custom", kind: "ops", remove_by: null, global: null, users: [] },
      { name: "connectors.hubspot", kind: "ops", remove_by: null, global: null, users: [] },
      { name: "development_start", kind: "release", remove_by: "2027-03-31", global: null, users: [] },
      { name: "status_panel", kind: "release", remove_by: "2027-03-31", global: null, users: [] },
      { name: "secret_shares", kind: "release", remove_by: "2027-03-31", global: null, users: [] },
      { name: "connectors.google_workspace", kind: "ops", remove_by: null, global: null, users: [] },
      { name: "first_guide", kind: "release", remove_by: "2027-04-01", global: null, users: [] },
      { name: "session_settings", kind: "release", remove_by: "2027-04-01", global: null, users: [] },
      { name: "front_check", kind: "ops", remove_by: null, global: null, users: [] },
      { name: "local_environment.serve", kind: "ops", remove_by: null, global: null, users: [] },
      { name: "cloud_setup", kind: "release", remove_by: "2027-04-02", global: null, users: [] },
    ]);
    expect(await w.call(human(A), "saas_flags.update", { name: "notice.slack", level: "user", user_id: B, value: "unset", version: 1 })).toEqual({ ok: true, item: { name: "notice.slack", level: "user", user_id: B, on: null, version: null } });
    expect(w.saasRecords().map((r) => r.saas)).toEqual([
      [{ kind: "flag", name: "notice.web_push", level: "global", before: null, after: true }],
      [{ kind: "flag", name: "notice.web_push", level: "global", before: true, after: false }],
      [{ kind: "flag", name: "notice.slack", level: "user", user_id: B, before: null, after: true }],
      [{ kind: "flag", name: "notice.slack", level: "user", user_id: B, before: true, after: null }],
    ]);
  });

  it("先に要るトグルが Off の人へは、On にできない（409 required_flag_off）。Off にすることと外すことはできる", async () => {
    const w = world();
    [A, B].forEach((u) => w.user(u));
    w.owners(A);
    const set = (name: string, value: string, version: number | null, user_id?: string) =>
      w.call(human(A), "saas_flags.update", { name, value, version, ...(user_id === undefined ? { level: "global" } : { level: "user", user_id }) });
    const refused = { ok: false, status: 409, reason: "required_flag_off" };
    await set("guide.safety_check", "off", null, B);
    expect(await set("guide.beginner_mode", "on", null, B)).toEqual(refused);
    expect(await set("guide.beginner_mode", "on", null)).toMatchObject({ ok: true });
    await set("guide.safety_check", "off", null);
    expect(await set("guide.beginner_mode", "on", 1)).toEqual(refused);
    expect(await set("guide.beginner_mode", "off", 1)).toMatchObject({ ok: true });
    expect(await set("guide.beginner_mode", "unset", 2)).toMatchObject({ ok: true });
  });

  it("定義に無いフラグは 404、段と利用者の組が合わなければ 400", async () => {
    const w = world();
    w.user(A);
    w.owners(A);
    expect(await w.call(human(A), "saas_flags.update", { name: "notice.unknown", level: "global", value: "on", version: null })).toEqual({ ok: false, status: 404, reason: "not_found" });
    expect(await w.call(human(A), "saas_flags.update", { name: "notice.slack", level: "user", value: "on", version: null })).toEqual({ ok: false, status: 400, reason: "item_invalid" });
  });

  it("退会した利用者の、利用者の段の値も消える", async () => {
    const w = world();
    [A, B].forEach((u) => w.user(u));
    w.owners(A);
    await w.call(human(A), "saas_flags.update", { name: "notice.slack", level: "user", user_id: B, value: "on", version: null });
    expect(await w.call(human(B), "users.delete", { version: 1 })).toEqual({ ok: true, item: { user_id: B } });
    expect(w.table.rows("saas").filter((r) => r["pk"] === "FLAGS")).toEqual([]);
  });
});
