import { IDEMPOTENCY_TTL_SECONDS } from "@nd-factory/contracts/operation";
import { DIAGNOSIS_LOG_FIELDS as F } from "@nd-factory/contracts/server-diagnosis";
import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AuthSetup, DelegationRecord, Principal } from "../src/auth/authenticate.ts";
import type { ScopeReader } from "../src/authorize.ts";
import { createClock } from "../src/clock.ts";
import { cond, putIfAbsent, replaceIfVersion, type TransactItem } from "../src/conditional-write.ts";
import type { StoredRow } from "../src/db.ts";
import { DISPATCH_REBUILD_LIMIT, DISPATCH_RESERVE_MS, DISPATCH_SUMMARY_MS, dispatch, readHttpCall, type DispatchDeps, type DispatchResult, type Handler, type HttpEvent, type OperationCall, type RequesterVerdict } from "../src/dispatch/dispatch.ts";
import type { HandlerOutput } from "../src/dispatch/types.ts";
import { IDEMPOTENCY_LEASE_MS, type ItemResult } from "../src/idempotency.ts";
import { createLogger } from "../src/log.ts";
import { addReadUnits, addWrites, HEAVY_READ_UNITS, noteReading } from "../src/read-meter.ts";
import { DISPATCH_OPERATIONS, NOTE_INCARNATION, NOTE_KEY, noteHandlers, realOperation } from "./fixtures/dispatch.ts";
import { projectsGet } from "./fixtures/operations.ts";
import { leakedSecrets, SECRET_SAMPLES } from "./fixtures/secrets.ts";
import { fakeScope, seedWorld } from "./fakes/scope.ts";
import { fakeTable, type FakeTable } from "./fakes/table.ts";

// DynamoDB と IdP には触れない。表は偽の表、主体は偽の読み手で決める（人は偽の Cognito の照らしと偽の表の対応の行、委任は偽の委任の行）か、渡した主体

const NOW = Date.parse("2026-11-21T03:04:05.000Z");

const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as `${K}_${string}`;

const OWNER = id("usr", 1);
const CREATED = id("usr", 2);
const TEAM_A = id("team", 10);
const TEAM_B = id("team", 11);
const P_A = id("prj", 20);
const P_B = id("prj", 21);
const DELEGATION = id("dlg", 30);
const IDEM_1 = "0193a1b2-0000-7000-8000-000000000001";
const IDEM_2 = "0193a1b2-0000-7000-8000-000000000002";

// 要求元のサインイン
const SUB = "acme-sub-1";
const OTHER_SUB = "acme-sub-2";
const SESSION = "acme-jti-1";
const BOUND_AT = "2026-11-21T03:00:00.000Z";
const AUTH_TIME = Date.parse(BOUND_AT) / 1000;
const HUMAN_TOKEN = "eyJhbGciOiJSUzI1NiJ9.e30.c2ln";
const BINDING_KEY = { pk: `COGNITO#${SUB}`, sk: "COGNITO" };
const REVOKED_KEY = { pk: `COGNITO#${SUB}`, sk: `REVOKED#${SESSION}` };

const human: Principal = { kind: "human", userId: OWNER, cognitoSub: SUB, sessionId: SESSION, boundAuthTime: BOUND_AT, authTime: AUTH_TIME };
// まだ結んでいない人（対応の行を持たない）と、そのセッションの取り消しの行の鍵
const NEW_SUB = "acme-new";
const NEW_SESSION = "jti-new";
const newcomer: Principal = { kind: "newcomer", login: { cognitoSub: NEW_SUB, username: NEW_SUB, sessionId: NEW_SESSION, idp: "google", subject: "s", authTime: AUTH_TIME, accountLabel: null, emailVerified: false } };
const NEW_REVOKED_KEY = { pk: `COGNITO#${NEW_SUB}`, sk: `REVOKED#${NEW_SESSION}` };
const delegate = (operations: "read" | "run" | "manage", projectIds = [P_A]): Principal => ({ kind: "delegation", userId: OWNER, delegationId: DELEGATION, scope: { projectIds, operations }, clientName: "acme-agent" });

const SECRET = randomBytes(32).toString("base64url");
const DELEGATION_TOKEN = `ndfd_${OWNER}.${DELEGATION}.${SECRET}`;
// 委任の行の世代（作り物の値）。偽の表の委任の行と、読み手が返す保存の値で同じにする
const DELEGATION_INCARNATION = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const delegationRecord = (operations: "read" | "run" | "manage" = "read"): DelegationRecord => ({
  secretSha256: createHash("sha256").update(SECRET).digest("hex"),
  expiresAt: new Date(NOW + 86_400_000).toISOString(),
  revokedAt: null,
  scope: { projectIds: [P_A], operations },
  clientName: "acme-agent",
  expireAt: null,
  stored: { version: { kind: "value", value: 1 }, incarnation: { kind: "value", value: DELEGATION_INCARNATION } },
});

type Setup = { table: FakeTable; deps: DispatchDeps; lines: string[]; readerCalls: string[]; authzItems: unknown[] };

const bindingRow = (sub: string, userId = OWNER, boundAt = BOUND_AT) => ({ pk: `COGNITO#${sub}`, sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: sub, user_id: userId, bound_auth_time: boundAt });

function setup(opts: { handlers?: Record<string, Handler>; delegation?: DelegationRecord | null; readerFail?: Error } = {}): Setup {
  const table = fakeTable();
  seedWorld(table, {
    seats: [{ teamId: TEAM_A, userId: OWNER, role: "owner" }],
    projects: [
      { projectId: P_A, teamId: TEAM_A },
      { projectId: P_B, teamId: TEAM_B },
    ],
  });
  table.seed("users", bindingRow(SUB));
  table.seed("users", bindingRow(OTHER_SUB));
  table.seed("users", { pk: `USER#${OWNER}`, sk: `DELEGATION#${DELEGATION}`, schema_version: 1, version: 1, incarnation: DELEGATION_INCARNATION });
  const lines: string[] = [];
  const readerCalls: string[] = [];
  const authzItems: unknown[] = [];
  const clock = createClock(() => NOW);
  const record = opts.delegation === undefined ? delegationRecord() : opts.delegation;
  const auth: AuthSetup = {
    // 偽の Cognito の照らし: 署名と claim を通した token として、要求元のサインインの claim を返す
    cognito: async () => ({ ok: true, value: { sub: SUB, username: "acme-user", authTime: AUTH_TIME, originJti: SESSION } }),
    webhookSecret: null,
    clock,
    readers: {
      async userOfSubject() {
        return null;
      },
      async loginState(sub, sessionId) {
        const row = await table.db.get("users", { pk: `COGNITO#${sub}`, sk: "COGNITO" }, true);
        const revoked = await table.db.get("users", { pk: `COGNITO#${sub}`, sk: `REVOKED#${sessionId}` }, true);
        return {
          binding: row === null ? null : { userId: row["user_id"] as typeof OWNER, boundAuthTime: String(row["bound_auth_time"]) },
          revocation: revoked === null ? null : { revokedAt: String(revoked["revoked_at"]) },
        };
      },
      async cognitoIdentity() {
        return null;
      },
      async delegation() {
        readerCalls.push("delegation");
        if (opts.readerFail !== undefined) throw opts.readerFail;
        return record;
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
    },
  };
  const scope = fakeScope(table);
  const recording: ScopeReader = {
    ...scope,
    async projectOfTarget(op, item, principal) {
      authzItems.push(item);
      return scope.projectOfTarget(op, item, principal);
    },
  };
  const deps: DispatchDeps = {
    operations: [...DISPATCH_OPERATIONS, projectsGet],
    handlers: opts.handlers ?? noteHandlers,
    scope: recording,
    auth,
    db: table.db,
    clock,
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, (line) => lines.push(line)),
  };
  return { table, deps, lines, readerCalls, authzItems };
}

// 本物の操作の定義 name だけを載せ、そのハンドラーを handler にした setup
function realOperationSetup(name: string, handler: Handler): Setup {
  const s = setup();
  const deps: DispatchDeps = { ...s.deps, operations: [realOperation(name)], handlers: { [name]: handler } };
  return { ...s, deps };
}

const call = (operation: string, items: readonly unknown[], over: Partial<OperationCall> = {}): OperationCall => ({
  endpoint: "user",
  channel: "screen",
  operation,
  token: null,
  principal: human,
  items,
  requestId: "req-1",
  remainingMs: () => 10_000,
  ...over,
});

// 認証を通す呼び出し（人の token）
const viaToken = (token: string, channel: "screen" | "api" = "screen"): Partial<OperationCall> => ({ principal: undefined, token, channel });

const problem = (status: number, reason: string | null): DispatchResult => ({ kind: "problem", status, reason });
const itemsOf = (result: DispatchResult) => (result.kind === "items" ? result.items : []);

const auditRows = (table: FakeTable) => table.rows("audit");
const summaryRows = (table: FakeTable) => auditRows(table).filter((row) => row["item_index"] === undefined);
const elementRows = (table: FakeTable) => auditRows(table).filter((row) => row["item_index"] !== undefined);
const stateWrites = (table: FakeTable, name = "notices") => table.transactions.filter((t) => t.some((i) => i.table === name));
const shapeOf = (t: readonly TransactItem[]) => t.map((i) => `${i.table}:${i.op}`);
const guardsOf = (t: readonly TransactItem[]) => t.filter((i) => i.table === "users" && i.op === "check");

// 全部か無かの notes.bulk で、2 つ目の要素（title "two"）が先置きの行に当たって外れる場面
const BULK_ITEMS = [
  { project_id: P_A, title: "one", idempotency_key: IDEM_1 },
  { project_id: P_A, title: "two", idempotency_key: IDEM_2 },
];
const seedNoteTwo = (table: FakeTable) => table.seed("notices", { pk: `PROJECT#${P_A}`, sk: "NOTE#two", schema_version: 1, version: 1, title: "two" });
// 2 つの借りを取るまでは足り、その後は要約の分（と slack）しか残らない残り時間。借りを手放せない
const leaseOnlyRemaining = (table: FakeTable, slack = 0) => () => DISPATCH_SUMMARY_MS + (table.rows("idempotency").length < 2 ? DISPATCH_RESERVE_MS : slack);

const revoke = (table: FakeTable) => table.seed("users", { ...REVOKED_KEY, schema_version: 1, cognito_sub: SUB, session_id: SESSION, revoked_at: "2026-11-21T03:04:00.000Z", expire_at: 1 });

const revokeNewcomer = (table: FakeTable) => table.seed("users", { ...NEW_REVOKED_KEY, schema_version: 1, cognito_sub: NEW_SUB, session_id: NEW_SESSION, revoked_at: "2026-11-21T03:04:00.000Z", expire_at: 1 });

function httpEvent(path: string, body: string | undefined, token: string | null = null, method = "POST"): HttpEvent {
  return {
    rawPath: path,
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    body,
    isBase64Encoded: false,
    requestContext: { requestId: "req-1", http: { method } },
  };
}

// noteHandlers のうち 1 つの操作のハンドラーだけを差し替えた表
const withHandler = (operation: string, handler: Handler): Record<string, Handler> => ({ ...noteHandlers, [operation]: handler });

// ハンドラーを包み、呼ばれるたびに note の返す値を控えてから中身を呼ぶ
function recordingHandler<T>(inner: Handler, note: (...args: Parameters<Handler>) => T): { log: T[]; handler: Handler } {
  const log: T[] = [];
  const handler: Handler = async (item, ctx) => {
    log.push(note(item, ctx));
    return inner(item, ctx);
  };
  return { log, handler };
}

// 表の get を包み、読む前に before を挟む（before が投げれば、その読みは失敗する）
type DbGet = DispatchDeps["db"]["get"];
function tappedGet(db: DispatchDeps["db"], before: (...args: Parameters<DbGet>) => void): DispatchDeps["db"] {
  return {
    ...db,
    get: async (table, key, consistent) => {
      before(table, key, consistent);
      return db.get(table, key, consistent);
    },
  };
}

// 現状固定テスト（#3930）: 記録の内訳は、多要素認証のできごとのほかは、成功した要素だけに残る
describe("dispatch: 要素の記録の内訳", () => {
  it.each([
    ["setting", { auditSetting: { scope: "pc", key: "flow.turns", action: "change" } }, false],
    ["settings", { auditSettings: [{ scope: "repo", key: "flow.turns", action: "add" }] }, false],
    ["saas", { auditSaas: [{ kind: "flag", name: "local_environment", level: "global", before: null, after: true }] }, false],
    ["github", { auditGithub: { repository_id: null, kind: "issue", outcome: "allowed" } }, false],
    ["browser", { auditBrowser: { event: "requested", origins: ["https://example.com"], reason: null } }, false],
    ["context_extension", { auditContextExtension: { wait_id: "a".repeat(64), answer: "extend" } }, false],
    ["plugin", { auditPlugin: { name: "notes", repository: "acme/skills", path: "skills/notes", before_commit_sha: null, after_commit_sha: "a".repeat(40) } }, false],
    ["mfa", { auditMfa: { event: "codes_locked" } }, true],
    ["feature", { auditFeature: "local_environment" }, false],
  ])("要素の記録の %s は、成功した要素に残す。断った要素に残すのは多要素認証だけ", async (column, fact, isKeptOnRefusal) => {
    const rowOf = async (result: ItemResult) => {
      const { table, deps } = setup({ handlers: { ...noteHandlers, "notes.create": async () => ({ result, writes: [], ...fact }) as HandlerOutput } });
      await dispatch(call("notes.create", [{ project_id: P_A, title: "one", idempotency_key: IDEM_1 }]), deps);
      expect(elementRows(table)).toHaveLength(1);
      return elementRows(table)[0]!;
    };
    expect((await rowOf({ ok: true, item: { title: "one" } }))[column]).toEqual(Object.values(fact)[0]);
    expect(column in (await rowOf({ ok: false, status: 409, reason: "version_mismatch" }))).toBe(isKeptOnRefusal);
  });
});

describe("dispatch: 書く要素と記録（I9・受け入れ条件 4）", () => {
  it("書く要素ごとに、状態・要素の記録の行・冪等の鍵の済みの行・要求元の照らしを 1 つのトランザクションで確定する", async () => {
    const { table, deps } = setup();
    const items = [
      { project_id: P_A, title: "one", idempotency_key: IDEM_1 },
      { project_id: P_A, title: "two", idempotency_key: IDEM_2 },
    ];
    const result = await dispatch(call("notes.create", items, viaToken(HUMAN_TOKEN)), deps);
    expect(itemsOf(result)).toEqual([
      { ok: true, item: { title: "one" } },
      { ok: true, item: { title: "two" } },
    ]);
    expect(stateWrites(table)).toHaveLength(2);
    for (const transaction of stateWrites(table)) {
      expect(shapeOf(transaction)).toEqual(["notices:put", "audit:put", "idempotency:put", "users:check", "users:check"]);
    }
    expect(table.rows("notices")).toHaveLength(2);
    expect(table.rows("idempotency").map((r) => r["state"])).toEqual(["settled", "settled"]);
    expect(elementRows(table)).toHaveLength(2);
    expect(summaryRows(table)).toHaveLength(1);
    expect(summaryRows(table)[0]).toMatchObject({ operation: "notes.create", result: { outcome: "ok", status: 200 }, pk: `PROJECT#${P_A}` });
  });

  it("要素の記録を書けないと 503 audit_unavailable を返し、状態も書かれず、残りの要素を処理しない", async () => {
    const { table, deps } = setup();
    table.seed("notices", { ...NOTE_KEY(P_A), schema_version: 1, version: 1, title: "before" });
    table.failNext("unavailable");
    // notes.rename の同じ対象の決まりは project_id のため、2 つ目は別の対象を指す（同じ対象なら本文の検査の 400 になる）
    const result = await dispatch(
      call("notes.rename", [
        { project_id: P_A, title: "after", version: 1 },
        { project_id: P_B, title: "later", version: 1 },
      ]),
      deps,
    );
    expect(result).toEqual(problem(503, "audit_unavailable"));
    expect(table.row("notices", NOTE_KEY(P_A))).toMatchObject({ title: "before", version: 1 });
    // 失敗した要素の確定と要約の行だけ
    expect(table.transactions).toHaveLength(2);
    expect(summaryRows(table)[0]).toMatchObject({ result: { outcome: "rejected", status: 503, reasons: ["audit_unavailable"] } });
  });

  it("ハンドラーが記録の表の書き換えを返すと 503 で確定しない", async () => {
    const tamper: Handler = async () => ({
      result: { ok: true, item: { title: "x" } },
      // 既にある記録の行の上書き（replaceIfVersion は組む時点で記録の表を拒むため、件を手で組む）
      writes: [{ table: "audit", op: "put", key: { pk: `PROJECT#${P_A}`, sk: "x" }, item: { pk: `PROJECT#${P_A}`, sk: "x", schema_version: 1, result: "ok" }, condition: cond.exists("pk"), onConflict: "fail" }],
    });
    const { table, deps } = setup({ handlers: withHandler("notes.rename", tamper) });
    const result = await dispatch(call("notes.rename", [{ project_id: P_A, title: "x", version: 1 }]), deps);
    expect(result).toEqual(problem(503, "unavailable"));
    expect(table.transactions.every((t) => t.every((i) => i.table === "audit" && i.op === "put"))).toBe(true);
  });

  it("本文の秘密の形の値は、記録の行とログに残らない", async () => {
    const { table, deps, lines } = setup();
    const secret = SECRET_SAMPLES["github_app_token"] ?? "";
    await dispatch(call("notes.create", [{ project_id: P_A, title: secret, idempotency_key: IDEM_1 }]), deps);
    expect(leakedSecrets(JSON.stringify(auditRows(table)))).toEqual([]);
    expect(leakedSecrets(lines.join("\n"))).toEqual([]);
    // 許した鍵の値のうち ID の形のものだけを写す
    expect(elementRows(table)[0]?.["target_ids"]).toEqual([P_A]);
  });

  it("版が合わない要素は 409 version_mismatch で、要素の記録の行も書かない", async () => {
    const { table, deps } = setup();
    table.seed("notices", { ...NOTE_KEY(P_A), schema_version: 1, version: 2, title: "before" });
    const result = await dispatch(call("notes.rename", [{ project_id: P_A, title: "after", version: 1 }]), deps);
    expect(itemsOf(result)).toEqual([{ ok: false, status: 409, reason: "version_mismatch" }]);
    expect(elementRows(table)).toHaveLength(0);
  });

  it("ハンドラーの結果が操作の結果の形に合わなければ 503 unavailable で確定しない", async () => {
    const wrong: Handler = async () => ({ result: { ok: true, item: { title: 1 } }, writes: [] });
    const { table, deps } = setup({ handlers: withHandler("notes.create", wrong) });
    await expect(dispatch(call("notes.create", [{ project_id: P_A, title: "x", idempotency_key: IDEM_1 }]), deps)).resolves.toEqual(problem(503, "unavailable"));
    expect(elementRows(table)).toHaveLength(0);
  });
});

describe("dispatch: 人の書き込みの要求元の照らし", () => {
  it("照らしの 2 件は対応の行（利用者と結んだ時刻）と取り消しの行が無いことを照らす", async () => {
    const { table, deps } = setup();
    await dispatch(call("notes.rename", [{ project_id: P_A, title: "x", version: 1 }]), deps);
    const [binding, revoked] = guardsOf(table.transactions[0] ?? []);
    expect(binding).toMatchObject({ key: BINDING_KEY, onConflict: "state_mismatch", condition: { kind: "and", of: [{ kind: "exists", path: "pk" }, { kind: "cmp", path: "user_id", value: OWNER }, { kind: "cmp", path: "bound_auth_time", value: BOUND_AT }] } });
    expect(revoked).toMatchObject({ key: REVOKED_KEY, onConflict: "state_mismatch", condition: { kind: "not_exists", path: "pk" } });
  });

  it("委任の書き込み・読む操作・sessions.delete には足さない", async () => {
    const { table, deps } = setup();
    await dispatch(call("notes.create", [{ project_id: P_A, title: "d", idempotency_key: IDEM_1 }], { principal: delegate("run") }), deps);
    await dispatch(call("sessions.delete", [{}]), deps);
    await dispatch(call("notes.get", [{ project_id: P_A }]), deps);
    expect(table.transactions.flatMap(guardsOf)).toEqual([]);
  });

  it("まだ結んでいない人の sessions.create には、取り消しの行が無いことの 1 件だけを足す", async () => {
    const { table, deps } = setup();
    await dispatch(call("sessions.create", [{ idempotency_key: IDEM_1 }], { principal: newcomer }), deps);
    expect(table.transactions.flatMap(guardsOf)).toEqual([{ table: "users", op: "check", key: NEW_REVOKED_KEY, condition: { kind: "not_exists", path: "pk" }, onConflict: "state_mismatch" }]);
  });

  it("既にある利用者の sessions.create は、記録と冪等の鍵の済みの行だけの書き込みにも足す", async () => {
    const { table, deps } = setup();
    await dispatch(call("sessions.create", [{ idempotency_key: IDEM_1 }]), deps);
    expect(shapeOf(table.transactions.find((t) => t.some((i) => i.table === "idempotency" && i.op === "put" && i.condition.kind === "and")) ?? [])).toEqual(["audit:put", "idempotency:put", "users:check", "users:check"]);
  });

  it("認証の後に要求元のセッションが取り消されたら、要素を書かずに 409 state_mismatch（ハンドラーの理由より先）", async () => {
    const { table, deps } = setup();
    table.seed("notices", { ...NOTE_KEY(P_A), schema_version: 1, version: 2, title: "before" });
    const racing: Handler = async (item, ctx) => {
      revoke(table);
      return noteHandlers["notes.rename"]!(item, ctx);
    };
    const result = await dispatch(call("notes.rename", [{ project_id: P_A, title: "after", version: 1 }], viaToken(HUMAN_TOKEN)), { ...deps, handlers: withHandler("notes.rename", racing) });
    expect(itemsOf(result)).toEqual([{ ok: false, status: 409, reason: "state_mismatch" }]);
    expect(table.row("notices", NOTE_KEY(P_A))).toMatchObject({ title: "before" });
  });

  it("要求元のログインを結び直した（bound_auth_time が違う）後の書き込みは 409 state_mismatch", async () => {
    const { table, deps } = setup();
    table.seed("users", bindingRow(SUB, OWNER, "2026-11-21T03:04:00.000Z"));
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "x", idempotency_key: IDEM_1 }]), deps);
    expect(itemsOf(result)).toEqual([{ ok: false, status: 409, reason: "state_mismatch" }]);
    expect(table.rows("notices")).toHaveLength(0);
  });

  it("要素ごとの操作は要素ごとに照らし、照らしの前に確定した要素は確定のまま残る", async () => {
    const { table, deps } = setup();
    let n = 0;
    const second: Handler = async (item, ctx) => {
      n += 1;
      if (n === 2) revoke(table);
      return noteHandlers["notes.create"]!(item, ctx);
    };
    const result = await dispatch(
      call("notes.create", [
        { project_id: P_A, title: "one", idempotency_key: IDEM_1 },
        { project_id: P_A, title: "two", idempotency_key: IDEM_2 },
      ]),
      { ...deps, handlers: withHandler("notes.create", second) },
    );
    expect(itemsOf(result)).toEqual([
      { ok: true, item: { title: "one" } },
      { ok: false, status: 409, reason: "state_mismatch" },
    ]);
    expect(table.rows("notices")).toHaveLength(1);
  });

  it("要求元のログインそのものを外す書き込みは、件を足さずにその条件へ要求元の条件を AND で足す", async () => {
    const { table, deps } = setup();
    const result = await dispatch(call("logins.delete", [{ cognito_sub: SUB, idempotency_key: IDEM_1 }]), deps);
    expect(itemsOf(result)).toEqual([{ ok: true, item: { cognito_sub: SUB } }]);
    const transaction = stateWrites(table, "users")[0] ?? [];
    expect(shapeOf(transaction)).toEqual(["users:delete", "audit:put", "idempotency:put", "users:check"]);
    expect(transaction[0]?.condition).toEqual({
      kind: "and",
      of: [
        { kind: "exists", path: "pk" },
        { kind: "and", of: [{ kind: "exists", path: "pk" }, { kind: "cmp", path: "user_id", op: "=", value: OWNER }, { kind: "cmp", path: "bound_auth_time", op: "=", value: BOUND_AT }] },
      ],
    });
    expect(guardsOf(transaction)[0]?.key).toEqual(REVOKED_KEY);
    expect(table.row("users", BINDING_KEY)).toBeUndefined();
  });

  it("全部か無かの操作は 1 つのトランザクションに 1 回だけ足し、外れたらどの要素も 409 state_mismatch", async () => {
    const ok = setup();
    await dispatch(call("notes.import", [{ project_id: P_A, title: "one" }, { project_id: P_A, title: "two" }]), ok.deps);
    expect(shapeOf(stateWrites(ok.table)[0] ?? [])).toEqual(["notices:put", "audit:put", "notices:put", "audit:put", "users:check", "users:check"]);

    const ng = setup();
    revoke(ng.table);
    const result = await dispatch(call("notes.import", [{ project_id: P_A, title: "one" }, { project_id: P_A, title: "two" }]), ng.deps);
    expect(itemsOf(result)).toEqual([
      { ok: false, status: 409, reason: "state_mismatch" },
      { ok: false, status: 409, reason: "state_mismatch" },
    ]);
    expect(ng.table.rows("notices")).toHaveLength(0);
  });
});

describe("dispatch: サインアウトしたセッションの初めてのサインイン（#107）", () => {
  const ITEM = { idempotency_key: IDEM_1 };
  const NEW_BINDING_KEY = { pk: `COGNITO#${NEW_SUB}`, sk: "COGNITO" };
  const UNIQUE_KEY = { pk: "LOGIN#google#s", sk: "LOGIN" };
  const row = (key: { pk: string; sk: string }, extra: Record<string, unknown>) => ({ ...key, schema_version: 1, version: 1, ...extra });
  const put = (key: { pk: string; sk: string }, extra: Record<string, unknown>): TransactItem => ({ table: "users", op: "put", key, item: row(key, extra), condition: cond.notExists("pk"), onConflict: "state_mismatch" });
  const signedIn: ItemResult = { ok: true, item: { user_id: CREATED } };

  // 認証を通った後、ハンドラーが書き込みを組んでいる間にサインアウトが確定する形
  const signingOut =
    (table: () => FakeTable, writes: readonly TransactItem[]): Handler =>
    async () => {
      revokeNewcomer(table());
      return { result: signedIn, writes, createdUserId: CREATED };
    };

  it("初めてのサインインは、認証の後にセッションが取り消されたら何も書かず 409 state_mismatch", async () => {
    const writes = [put(UNIQUE_KEY, { user_id: CREATED, cognito_sub: NEW_SUB }), put(NEW_BINDING_KEY, { user_id: CREATED, cognito_sub: NEW_SUB })];
    const s: Setup = setup({ handlers: withHandler("sessions.create", signingOut(() => s.table, writes)) });
    const result = await dispatch(call("sessions.create", [ITEM], { principal: newcomer }), s.deps);
    expect(itemsOf(result)).toEqual([{ ok: false, status: 409, reason: "state_mismatch" }]);
    expect(s.table.row("users", UNIQUE_KEY)).toBeUndefined();
    expect(s.table.row("users", NEW_BINDING_KEY)).toBeUndefined();
    expect(elementRows(s.table)).toEqual([]);
  });

  it("ログインの付け替えは、認証の後にセッションが取り消されたら結び付きを書き換えず 409 state_mismatch", async () => {
    const before = row(UNIQUE_KEY, { user_id: CREATED, cognito_sub: "acme-old" });
    const relink: TransactItem = { table: "users", op: "put", key: UNIQUE_KEY, item: { ...before, version: 2, cognito_sub: NEW_SUB }, condition: cond.eq("cognito_sub", "acme-old"), onConflict: "state_mismatch" };
    const s: Setup = setup({ handlers: withHandler("sessions.create", signingOut(() => s.table, [relink, put(NEW_BINDING_KEY, { user_id: CREATED, cognito_sub: NEW_SUB })])) });
    s.table.seed("users", before);
    const result = await dispatch(call("sessions.create", [ITEM], { principal: newcomer }), s.deps);
    expect(itemsOf(result)).toEqual([{ ok: false, status: 409, reason: "state_mismatch" }]);
    expect(s.table.row("users", UNIQUE_KEY)).toMatchObject({ cognito_sub: "acme-old", version: 1 });
    expect(s.table.row("users", NEW_BINDING_KEY)).toBeUndefined();
  });

  it("取り消しの行が無ければ、対応の行を持たないまだ結んでいない人の確定は通る", async () => {
    const create: Handler = async () => ({ result: signedIn, writes: [put(NEW_BINDING_KEY, { user_id: CREATED, cognito_sub: NEW_SUB })], createdUserId: CREATED });
    const { table, deps } = setup({ handlers: withHandler("sessions.create", create) });
    const result = await dispatch(call("sessions.create", [ITEM], { principal: newcomer }), deps);
    expect(itemsOf(result)).toEqual([signedIn]);
    expect(table.row("users", NEW_BINDING_KEY)).toMatchObject({ user_id: CREATED });
  });

  const REVOKED_ITEM: ItemResult = { ok: false, status: 409, reason: "state_mismatch" };

  // sessions.create を 1 回目まで通し、同じ冪等キーで送り直せる形にする
  async function sentOnce(principal: Principal, handler: Handler = noteHandlers["sessions.create"]!) {
    const { log: calls, handler: counted } = recordingHandler(handler, (item) => item);
    const s = setup({ handlers: withHandler("sessions.create", counted) });
    const send = (deps: DispatchDeps = s.deps) => dispatch(call("sessions.create", [ITEM], { principal }), deps);
    const first = await send();
    return { ...s, calls, send, first };
  }

  const subjects = [
    ["まだ結んでいない人", newcomer, revokeNewcomer, NEW_REVOKED_KEY],
    ["人", human, revoke, REVOKED_KEY],
  ] as const;

  it.each(subjects)("%sの送り直しは、取り消しの行が無ければハンドラーを呼ばずに 1 回目の結果を返す", async (_, principal) => {
    const s = await sentOnce(principal);
    expect(itemsOf(s.first)).toMatchObject([{ ok: true }]);
    await expect(s.send()).resolves.toEqual(s.first);
    expect(s.calls).toHaveLength(1);
  });

  it.each(subjects)("%sの送り直しは、サインアウトの後は保存済みの成功を返さず 409 state_mismatch（取り消しの行を強整合で読む）", async (_, principal, signOut, revokedKey) => {
    const s = await sentOnce(principal);
    signOut(s.table);
    const reads: unknown[] = [];
    const db = tappedGet(s.deps.db, (table, key, consistent) => {
      if (table === "users") reads.push([key, consistent]);
    });
    expect(itemsOf(await s.send({ ...s.deps, db }))).toEqual([REVOKED_ITEM]);
    expect(reads).toContainEqual([revokedKey, true]);
    expect(s.calls).toHaveLength(1);
  });

  it("取り消しの行を読めない送り直しは、保存済みの成功を返さず要求全体の 503 unavailable", async () => {
    const s = await sentOnce(newcomer);
    const db = tappedGet(s.deps.db, (_table, key) => {
      if (key.sk === NEW_REVOKED_KEY.sk) throw new Error("unavailable");
    });
    await expect(s.send({ ...s.deps, db })).resolves.toEqual(problem(503, "unavailable"));
    expect(s.lines.map((l) => JSON.parse(l))).toContainEqual(expect.objectContaining({ level: "error", msg: "取り消しの行を読めない", error: "Error" }));
    // 何も書いていないため、同じ冪等キーで送り直せる
    await expect(s.send()).resolves.toEqual(s.first);
  });

  it("保存済みの失敗は、取り消しの行を読まずに 1 回目の結果のまま返す", async () => {
    const conflicting: Handler = async () => ({ result: { ok: false, status: 409, reason: "state_mismatch", fields: ["/0"] }, writes: [] });
    const s = await sentOnce(newcomer, conflicting);
    revokeNewcomer(s.table);
    await expect(s.send()).resolves.toEqual(s.first);
  });

  it("sessions.create のほかの操作の送り直しは、サインアウトの後も保存済みの成功を返す", async () => {
    const { table, deps } = setup();
    const item = { project_id: P_A, title: "one", idempotency_key: IDEM_1 };
    const first = await dispatch(call("notes.create", [item]), deps);
    revoke(table);
    await expect(dispatch(call("notes.create", [item]), deps)).resolves.toEqual(first);
  });
});

describe("dispatch: 本文は配列（I12・受け入れ条件 5）", () => {
  it('HTTP の {"a": 1} の本文は 400 body_not_array で、記録の行を 1 件書く', async () => {
    const { table, deps } = setup({ delegation: delegationRecord() });
    const read = readHttpCall(httpEvent("/v1/notes/get", '{"a": 1}', DELEGATION_TOKEN), () => 10_000);
    // 経路は形の正本の表で引くため、作り物の操作の経路は 404。呼び出しを作り物の操作の名前へ置き替える
    expect(read).toMatchObject({ operation: "", fault: { status: 404, reason: null } });
    const real = readHttpCall(httpEvent("/v1/projects/get", '{"a": 1}', DELEGATION_TOKEN), () => 10_000);
    if ("kind" in real) throw new Error("呼び出しに読めない");
    const result = await dispatch({ ...real, operation: "notes.get" }, deps);
    expect(result).toEqual(problem(400, "body_not_array"));
    expect(summaryRows(table)).toHaveLength(1);
    expect(summaryRows(table)[0]).toMatchObject({ result: { outcome: "rejected", status: 400, reasons: ["body_not_array"] } });
  });

  it("MCP の入口から配列でない要素を渡しても 400 body_not_array", async () => {
    const { deps } = setup();
    const result = await dispatch(call("notes.get", { a: 1 } as unknown as unknown[], { endpoint: "mcp", channel: "mcp", principal: delegate("read") }), deps);
    expect(result).toEqual(problem(400, "body_not_array"));
  });

  it("MCP の入口の空・重なり・数の越えも HTTP と同じ順で照らす", async () => {
    const { deps } = setup();
    const mcp = { endpoint: "mcp", channel: "mcp", principal: delegate("run") } as const;
    await expect(dispatch(call("notes.get", [], mcp), deps)).resolves.toEqual(problem(400, "body_empty"));
    await expect(dispatch(call("notes.get", [{ project_id: P_A }, { project_id: P_A }], mcp), deps)).resolves.toEqual(problem(400, "duplicate_item"));
    const four = [1, 2, 3, 4].map((n) => ({ project_id: P_A, title: `t${n}` }));
    await expect(dispatch(call("notes.import", four, mcp), deps)).resolves.toEqual({ ...problem(400, "too_many_items"), capacity: { now: 4, limit: 3, unit: "items", reduce: "split" } });
  });
});

describe("dispatch: 同じ対象の決まりで重なりを拒否する（#111 の受け入れ条件 2・3）", () => {
  // 本物の logins.delete の操作の定義（sameTarget は idp・subject）に、呼ばれた回数を数えるハンドラーを組む
  const LOGIN = { idp: "google", subject: "acme-subject-1" } as const;
  const sameLoginTwice = [
    { ...LOGIN, bound_auth_time: "2026-11-21T03:00:00.000Z", idempotency_key: IDEM_1 },
    { ...LOGIN, bound_auth_time: "2026-11-21T03:01:00.000Z", idempotency_key: IDEM_2 },
  ];

  function countingSetup() {
    let calls = 0;
    const counting: Handler = async () => {
      calls += 1;
      return { result: { ok: true, item: LOGIN }, writes: [] };
    };
    return { ...realOperationSetup("logins.delete", counting), calls: () => calls };
  }

  it("HTTP で idp と subject が同じ 2 アイテムを送ると、照合の値と冪等キーが違っても 400 duplicate_item で、ハンドラーを呼ばない", async () => {
    const { deps, table, calls } = countingSetup();
    const read = readHttpCall(httpEvent("/v1/logins/delete", JSON.stringify(sameLoginTwice), HUMAN_TOKEN), () => 10_000);
    if ("kind" in read) throw new Error("呼び出しに読めない");
    expect(read).toMatchObject({ operation: "logins.delete", fault: { status: 400, reason: "duplicate_item" } });
    await expect(dispatch(read, deps)).resolves.toEqual(problem(400, "duplicate_item"));
    expect(calls()).toBe(0);
    // アイテムごとの処理（冪等キーの照合）へ進まないため、冪等キーの行も要素の記録の行も書かない
    expect(table.rows("idempotency")).toHaveLength(0);
    expect(elementRows(table)).toHaveLength(0);
  });

  it("MCP の arguments.items で同じ 2 アイテムを送っても 400 duplicate_item で、ハンドラーを呼ばない", async () => {
    const { deps, calls } = countingSetup();
    const mcp = { endpoint: "mcp", channel: "mcp", principal: human } as const;
    await expect(dispatch(call("logins.delete", sameLoginTwice, mcp), deps)).resolves.toEqual(problem(400, "duplicate_item"));
    expect(calls()).toBe(0);
  });
});

describe("dispatch: 認証と要求全体の拒み", () => {
  it("POST でない要求は認証の前に 405 で、主体の無い記録の行を 1 件書く", async () => {
    const { table, deps, readerCalls } = setup();
    const result = await dispatch(call("notes.get", [], { ...viaToken(DELEGATION_TOKEN, "api"), fault: { status: 405, reason: null } }), deps);
    expect(result).toEqual(problem(405, null));
    expect(readerCalls).toEqual([]);
    expect(String(summaryRows(table)[0]?.["pk"])).toBe("ANON#2026-11-21");
  });

  it("受け口と操作の受け口が食い違えば 405", async () => {
    const { deps } = setup();
    await expect(dispatch(call("notes.get", [{ project_id: P_A }], { endpoint: "machine", channel: "machine" }), deps)).resolves.toEqual(problem(405, null));
  });

  it("token の誤りは 401 unauthorized で、主体の無い記録の行を 1 件書く", async () => {
    const { table, deps } = setup({ delegation: null });
    const result = await dispatch(call("notes.get", [{ project_id: P_A }], viaToken(DELEGATION_TOKEN, "api")), deps);
    expect(result).toEqual(problem(401, "unauthorized"));
    expect(summaryRows(table)).toHaveLength(1);
    expect(String(summaryRows(table)[0]?.["pk"])).toBe("ANON#2026-11-21");
  });

  it("断たれたセッションの token は 401 session_ended", async () => {
    const { table, deps } = setup();
    revoke(table);
    await expect(dispatch(call("notes.get", [{ project_id: P_A }], viaToken(HUMAN_TOKEN)), deps)).resolves.toEqual(problem(401, "session_ended"));
  });

  it("sessions.delete は取り消しの行があっても通り、その revoked_at をハンドラーへ渡す", async () => {
    const { table, deps } = setup();
    revoke(table);
    const result = await dispatch(call("sessions.delete", [{}], viaToken(HUMAN_TOKEN)), deps);
    expect(itemsOf(result)).toEqual([{ ok: true, item: { revoked_at: "2026-11-21T03:04:00.000Z" } }]);
  });

  it("認証の依存先に届かないときは 503 unavailable で、記録の行を書けなくても 503 unavailable のまま", async () => {
    const { table, deps } = setup({ readerFail: Object.assign(new Error("down"), { name: "InternalServerError" }) });
    table.failNext("unavailable");
    const result = await dispatch(call("notes.get", [{ project_id: P_A }], viaToken(DELEGATION_TOKEN, "api")), deps);
    expect(result).toEqual(problem(503, "unavailable"));
  });

  it("渡した主体（MCP の tools/call）があれば認証を繰り返さない", async () => {
    const { deps, readerCalls } = setup();
    const result = await dispatch(call("notes.get", [{ project_id: P_A }], { endpoint: "mcp", channel: "mcp", principal: delegate("read"), token: null }), deps);
    expect(result.kind).toBe("items");
    expect(readerCalls).toEqual([]);
  });

  it("フロントと MCP から同じ操作を呼ぶと同じ要素の結果になる", async () => {
    const a = setup();
    const b = setup();
    const items = [{ project_id: P_A }, { project_id: P_B }];
    const screen = await dispatch(call("notes.get", items, viaToken(HUMAN_TOKEN)), a.deps);
    const mcp = await dispatch(call("notes.get", items, { endpoint: "mcp", channel: "mcp", principal: delegate("read", [P_A, P_B]) }), b.deps);
    expect(mcp).toEqual(screen);
    expect(itemsOf(screen)).toEqual([
      { ok: true, item: { project_id: P_A, title: "acme" } },
      { ok: false, status: 404, reason: "not_found" },
    ]);
  });

  it("人だけの操作を委任から呼ぶと 403 human_only でハンドラーを呼ばない", async () => {
    let called = false;
    const purge: Handler = async () => {
      called = true;
      return { result: { ok: true, item: {} }, writes: [] };
    };
    const { deps } = setup({ handlers: withHandler("notes.purge", purge) });
    const result = await dispatch(call("notes.purge", [{ project_id: P_A }], viaToken(DELEGATION_TOKEN, "api")), deps);
    expect(result).toEqual(problem(403, "human_only"));
    expect(called).toBe(false);
  });

  it("委任の種類が操作の印より弱いと 403 scope_insufficient", async () => {
    const { deps } = setup({ delegation: delegationRecord("read") });
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "x", idempotency_key: IDEM_1 }], viaToken(DELEGATION_TOKEN, "api")), deps);
    expect(result).toEqual(problem(403, "scope_insufficient"));
  });

  it("形の未定の操作は 503 unavailable とログの error（操作の名前だけ）で、要約の行を 1 件書く", async () => {
    const { table, deps, lines } = setup();
    const result = await dispatch(call("projects.get", [{ project_id: P_A }], { principal: delegate("read"), channel: "api" }), deps);
    expect(result).toEqual(problem(503, "unavailable"));
    expect(lines.map((l) => JSON.parse(l))).toContainEqual(expect.objectContaining({ level: "error", msg: "操作の形が未定かハンドラーが無い", operation: "projects.get" }));
    expect(summaryRows(table)).toHaveLength(1);
  });

  it("ハンドラーの表に無い操作は 503 unavailable", async () => {
    const { deps } = setup({ handlers: {} });
    await expect(dispatch(call("notes.get", [{ project_id: P_A }]), deps)).resolves.toEqual(problem(503, "unavailable"));
  });
});

// 現状固定: 認可の前後で要求全体を断る道
describe("dispatch: 認可の前後の拒み", () => {
  const errorsOf = (lines: readonly string[]) => lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["level"] === "error");

  it("ハンドラーの表に無い操作は、理由を error のログに残し、認可の読み手を呼ばない", async () => {
    const { deps, lines, authzItems } = setup({ handlers: {} });
    await dispatch(call("notes.get", [{ project_id: P_A }]), deps);
    expect(errorsOf(lines)[0]).toMatchObject({ msg: "操作の形が未定かハンドラーが無い", operation: "notes.get" });
    expect(authzItems).toEqual([]);
  });

  it("認可の読み手が失敗したら、ハンドラーを呼ばずに 503 unavailable で、例外の名前だけをログに残す", async () => {
    const { log, handler } = recordingHandler(noteHandlers["notes.get"]!, (item) => item);
    const { deps, lines } = setup({ handlers: withHandler("notes.get", handler) });
    const scope: ScopeReader = {
      ...deps.scope,
      projectOfTarget: async () => {
        throw Object.assign(new Error("ops@corp.test"), { name: "InternalServerError" });
      },
    };
    await expect(dispatch(call("notes.get", [{ project_id: P_A }]), { ...deps, scope })).resolves.toEqual(problem(503, "unavailable"));
    expect(log).toEqual([]);
    expect(errorsOf(lines)[0]).toMatchObject({ msg: "認可の読み手が失敗した", error: "InternalServerError" });
    expect(lines.join("\n")).not.toContain("ops@corp.test");
  });

  it("ミッションに閉じた操作を断るときは、人が開くページを最初の要素の場所で返し、要素の対象を要約の行に残す", async () => {
    const { table, deps } = setup();
    const closed = { ...DISPATCH_OPERATIONS.find((op) => op.name === "notes.create")!, missionClosed: { when: "always", path: "/notes?project={project_id}" } as const };
    const principal: Principal = { kind: "mission", userId: OWNER, sessionId: null };
    const items = [P_A, P_B].map((project_id, i) => ({ project_id, title: "x", idempotency_key: [IDEM_1, IDEM_2][i] }));
    const result = await dispatch(call("notes.create", items, { principal, channel: "api" }), { ...deps, operations: [closed], webOrigin: "https://app.example.test" });
    expect(result).toEqual({ ...problem(403, "human_only"), url: `https://app.example.test/notes?project=${P_A}` });
    expect(summaryRows(table)[0]?.["target_ids"]).toEqual(expect.arrayContaining([P_A, P_B]));
  });

  it("形の誤りの要素が先にあっても、認可の答えは元の番号の要素に当てる", async () => {
    const { deps } = setup();
    const result = await dispatch(call("notes.get", [{ project_id: "prj_bad" }, { project_id: P_B }, { project_id: P_A }]), deps);
    expect(itemsOf(result)).toEqual([
      { ok: false, status: 400, reason: "item_invalid", fields: ["/0/project_id"] },
      { ok: false, status: 404, reason: "not_found" },
      { ok: true, item: { project_id: P_A, title: "acme" } },
    ]);
  });
});

describe("dispatch: 要素ごとの判定", () => {
  it("形の誤り → 見えない の順で要素の結果にし、形の誤りの要素は認可へ渡さない", async () => {
    const { deps, authzItems } = setup();
    const result = await dispatch(call("notes.get", [{ project_id: P_A }, { project_id: P_B }, { project_id: "prj_bad" }]), deps);
    expect(itemsOf(result)).toEqual([
      { ok: true, item: { project_id: P_A, title: "acme" } },
      { ok: false, status: 404, reason: "not_found" },
      { ok: false, status: 400, reason: "item_invalid", fields: ["/2/project_id"] },
    ]);
    expect(authzItems).toEqual([{ project_id: P_A }, { project_id: P_B }]);
  });

  it("同じ冪等の鍵の 2 回目は前の結果を返して状態を変えず、中身が違えば 422", async () => {
    const { table, deps } = setup();
    const item = { project_id: P_A, title: "one", idempotency_key: IDEM_1 };
    const first = await dispatch(call("notes.create", [item]), deps);
    const second = await dispatch(call("notes.create", [item]), deps);
    expect(second).toEqual(first);
    expect(stateWrites(table)).toHaveLength(1);
    const reused = await dispatch(call("notes.create", [{ ...item, title: "other" }]), deps);
    expect(itemsOf(reused)).toEqual([{ ok: false, status: 422, reason: "idempotency_key_reused" }]);
  });

  it("logins.delete の認可の対象は主体の利用者自身で、外したログインの送り直しは 404 でなく 1 回目の成功を返す", async () => {
    const { table, deps, authzItems } = setup();
    const item = { cognito_sub: OTHER_SUB, idempotency_key: IDEM_1 };
    const first = await dispatch(call("logins.delete", [item]), deps);
    expect(itemsOf(first)).toEqual([{ ok: true, item: { cognito_sub: OTHER_SUB } }]);
    expect(authzItems).toEqual([{ user_id: OWNER }]);
    expect(table.row("users", { pk: `COGNITO#${OTHER_SUB}`, sk: "COGNITO" })).toBeUndefined();
    await expect(dispatch(call("logins.delete", [item]), deps)).resolves.toEqual(first);
    // 鍵の違う要求は、ハンドラーが行の無いことを照らして 404
    expect(itemsOf(await dispatch(call("logins.delete", [{ ...item, idempotency_key: IDEM_2 }]), deps))).toEqual([{ ok: false, status: 404, reason: "not_found" }]);
  });

  it("ハンドラーの想定しない例外は 503 unavailable で、前の要素は確定済み", async () => {
    const failing: Handler = async (item, ctx) => {
      if ((item as { title: string }).title === "boom") throw new TypeError("bug");
      return noteHandlers["notes.create"]!(item, ctx);
    };
    const { table, deps, lines } = setup({ handlers: withHandler("notes.create", failing) });
    const result = await dispatch(
      call("notes.create", [
        { project_id: P_A, title: "ok", idempotency_key: IDEM_1 },
        { project_id: P_A, title: "boom", idempotency_key: IDEM_2 },
      ]),
      deps,
    );
    expect(result).toEqual(problem(503, "unavailable"));
    expect(table.rows("notices")).toHaveLength(1);
    expect(lines.map((l) => JSON.parse(l))).toContainEqual(expect.objectContaining({ level: "error", error: "TypeError", request_id: "req-1" }));
  });

  it("残り時間が予備の時間ちょうどなら処理し、下回れば残りを処理せずに 503", async () => {
    const enough = setup();
    await expect(dispatch(call("notes.get", [{ project_id: P_A }], { remainingMs: () => DISPATCH_RESERVE_MS }), enough.deps)).resolves.toMatchObject({ kind: "items" });
    const short = setup();
    let left = DISPATCH_RESERVE_MS;
    const items = [
      { project_id: P_A, title: "one", idempotency_key: IDEM_1 },
      { project_id: P_A, title: "two", idempotency_key: IDEM_2 },
    ];
    await expect(dispatch(call("notes.create", items, { remainingMs: () => left-- }), short.deps)).resolves.toEqual(problem(503, "unavailable"));
    expect(short.table.rows("notices")).toHaveLength(1);
  });

  it("委任の読む操作は、要約の行を書けないと値を返さず 503 audit_unavailable", async () => {
    const { table, deps } = setup();
    table.failNext("unavailable");
    await expect(dispatch(call("notes.get", [{ project_id: P_A }], { principal: delegate("read"), channel: "api" }), deps)).resolves.toEqual(problem(503, "audit_unavailable"));
  });

  it("人のフロントの読むだけの要求は、記録を書けない状態でも値を返し、行を増やさない", async () => {
    const { table, deps } = setup();
    table.failNext("unavailable");
    expect(itemsOf(await dispatch(call("notes.get", [{ project_id: P_A }]), deps))).toEqual([{ ok: true, item: { project_id: P_A, title: "acme" } }]);
    expect(auditRows(table)).toEqual([]);
  });

  it("人のフロントの読むだけの要求がサーバーの失敗で終わると行を増やさず、同じ失敗でも書く要求は行を残す", async () => {
    const failing: Handler = async () => Promise.reject(new Error("boom"));
    const { table, deps } = setup({ handlers: { "notes.get": failing, "notes.rename": failing } });
    expect(await dispatch(call("notes.get", [{ project_id: P_A }]), deps)).toEqual(problem(503, "unavailable"));
    expect(auditRows(table)).toEqual([]);
    expect(await dispatch(call("notes.rename", [{ project_id: P_A, title: "x", version: 1 }]), deps)).toEqual(problem(503, "unavailable"));
    expect(summaryRows(table)).toMatchObject([{ operation: "notes.rename", result: { outcome: "rejected", status: 503 } }]);
  });

  it("断られ続ける要求は、初めの 1 件を書けなければ拒否し、続く分は記録を書けなくても同じ結果を返す", async () => {
    const { table, deps } = setup();
    const refused = () => dispatch(call("notes.get", [{ project_id: P_B }]), deps);
    table.failNext("unavailable");
    expect(await refused()).toEqual(problem(503, "audit_unavailable"));
    expect(itemsOf(await refused())).toMatchObject([{ ok: false, status: 404 }]);
    table.failNext("unavailable");
    expect(itemsOf(await refused())).toMatchObject([{ ok: false, status: 404 }]);
    expect(auditRows(table)).toHaveLength(1);
  });

  it("書く要求は、断られ続ければまとめ、1 つでも通った要素があれば 1 件ずつ残す", async () => {
    const { table, deps } = setup();
    const missing = { project_id: P_B, title: "x", version: 1 };
    for (let i = 0; i < 2; i += 1) await dispatch(call("notes.rename", [missing]), deps);
    expect(summaryRows(table)).toHaveLength(1);
    const partly = { ...deps, handlers: { "notes.rename": async () => ({ result: { ok: true, item: { title: "x" } }, writes: [] }) } as Record<string, Handler> };
    for (let i = 0; i < 2; i += 1) expect(itemsOf(await dispatch(call("notes.rename", [missing, { ...missing, project_id: P_A }]), partly)).map((r) => r.ok)).toEqual([false, true]);
    expect(summaryRows(table)).toHaveLength(3);
  });

  it("定期の通信の印を付けた操作だけが、成功しても要素と要約の行を残さず、状態は書く", async () => {
    const { table, deps } = setup();
    const periodic = { ...deps, operations: deps.operations.map((op) => (op.name === "notes.create" ? { ...op, periodic: true } : op)) };
    const create = (title: string, idempotency_key: string) => call("notes.create", [{ project_id: P_A, title, idempotency_key }]);
    expect(itemsOf(await dispatch(create("one", IDEM_1), periodic))).toMatchObject([{ ok: true }]);
    expect(table.rows("notices")).toHaveLength(1);
    expect(auditRows(table)).toEqual([]);
    expect(itemsOf(await dispatch(create("two", IDEM_2), deps))).toMatchObject([{ ok: true }]);
    expect([elementRows(table).length, summaryRows(table).length]).toEqual([1, 1]);
  });

  it("まだ結んでいない人が利用者を作った要素と要約は、作った利用者の人の主体で記録する", async () => {
    const create: Handler = async () => ({ result: { ok: true, item: { user_id: CREATED } }, writes: [], createdUserId: CREATED });
    const { table, deps } = setup({ handlers: withHandler("sessions.create", create) });
    await dispatch(call("sessions.create", [{ idempotency_key: IDEM_1 }], { principal: newcomer }), deps);
    expect(auditRows(table).map((r) => [r["pk"], (r["actor"] as Record<string, unknown>)["kind"]])).toEqual([
      [`USER#${CREATED}`, "human"],
      [`USER#${CREATED}`, "human"],
    ]);
    expect(JSON.stringify(auditRows(table))).not.toContain("acme-new");
  });
});

describe("dispatch: 全部か無か", () => {
  it("1 つの要素が失敗すると確定せず、ほかの要素は 409 not_applied", async () => {
    const { table, deps } = setup();
    const result = await dispatch(
      call("notes.import", [
        { project_id: P_A, title: "one" },
        { project_id: P_A, title: "" },
      ]),
      deps,
    );
    expect(itemsOf(result)).toEqual([
      { ok: false, status: 409, reason: "not_applied" },
      { ok: false, status: 400, reason: "item_invalid", fields: ["/1/title"] },
    ]);
    expect(table.rows("notices")).toHaveLength(0);
  });

  it("確定の条件が外れた要素はその理由、ほかの要素は 409 not_applied", async () => {
    const { table, deps } = setup();
    table.seed("notices", { pk: `PROJECT#${P_A}`, sk: "NOTE#two", schema_version: 1, version: 1, title: "two" });
    const result = await dispatch(
      call("notes.import", [
        { project_id: P_A, title: "one" },
        { project_id: P_A, title: "two" },
      ]),
      deps,
    );
    expect(itemsOf(result)).toEqual([
      { ok: false, status: 409, reason: "not_applied" },
      { ok: false, status: 409, reason: "state_mismatch" },
    ]);
    expect(table.rows("notices")).toHaveLength(1);
  });
});

describe("dispatch: 全部か無かで確定済みのアイテムを含む送り直し（#151 の受け入れ条件 4・6・7・8）", () => {
  // 本物の projects.create・repositories.add の操作の定義に、名前（リポジトリ）が REJECTED のアイテムを 409 state_mismatch で拒む偽のハンドラーを組む。
  // 成功したアイテムは作った行を表 made に書き、結果の ID は送った名前の連番から作る
  const REJECTED = "acme/rejected";
  const IDEM_3 = "0193a1b2-0000-7000-8000-000000000003";
  type Case = { name: "projects.create" | "repositories.add"; item: (label: string, key: string) => Record<string, unknown>; ok: (n: number) => Record<string, unknown> };
  const cases: Case[] = [
    {
      name: "projects.create",
      item: (label, key) => ({ team_id: TEAM_A, name: label, primary_repository: label, idempotency_key: key }),
      ok: (n) => ({ project_id: id("prj", 0x100 + n), team_id: TEAM_A }),
    },
    {
      name: "repositories.add",
      item: (label, key) => ({ project_id: P_A, github_repo: label, idempotency_key: key }),
      ok: (n) => ({ repo_id: id("repo", 0x100 + n), project_id: P_A }),
    },
  ];
  const notApplied = { ok: false, status: 409, reason: "not_applied" };
  const rejected = { ok: false, status: 409, reason: "state_mismatch" };

  function realSetup(c: Case) {
    const labels: string[] = [];
    const handler: Handler = async (item) => {
      const fields = item as Record<string, unknown>;
      const label = String(fields["primary_repository"] ?? fields["github_repo"]);
      if (label === REJECTED) return { result: rejected, writes: [] };
      if (!labels.includes(label)) labels.push(label);
      const n = labels.indexOf(label) + 1;
      return { result: { ok: true, item: c.ok(n) }, writes: [putIfAbsent({ table: "projects", item: { pk: `MADE#${label}`, sk: "MADE", schema_version: 1, version: 1 }, onConflict: "state_mismatch" })] };
    };
    return realOperationSetup(c.name, handler);
  }

  // 偽のハンドラーの書き込みは projects の表へ MADE# の pk で置く（setup が置く行と分けて数える）
  const madeRows = (table: FakeTable) => table.rows("projects").filter((r) => String(r["pk"]).startsWith("MADE#"));
  const keysOf = (table: FakeTable) => table.rows("idempotency").map((r) => [r["key"], r["state"]]);

  for (const c of cases) {
    it(`${c.name}: 確定済みの A・拒まれる B・新しい C を送り直すと、A は確定した結果・B はその理由・C は 409 not_applied で、今回のアイテムは何も書かない`, async () => {
      const { table, deps } = realSetup(c);
      const a = c.item("acme/a", IDEM_1);
      const first = await dispatch(call(c.name, [a]), deps);
      expect(itemsOf(first)).toEqual([{ ok: true, item: c.ok(1) }]);
      const elementsBefore = elementRows(table).length;
      const summariesBefore = summaryRows(table).length;

      const second = await dispatch(call(c.name, [a, c.item(REJECTED, IDEM_2), c.item("acme/c", IDEM_3)], { requestId: "req-2" }), deps);
      expect(itemsOf(second)).toEqual([{ ok: true, item: c.ok(1) }, rejected, notApplied]);
      // (1) 偽のハンドラーが書く表には A の行だけがあり、B と C の行は無い
      expect(madeRows(table).map((r) => r["pk"])).toEqual(["MADE#acme/a"]);
      // (2) 2 回目の要求の ID を持つアイテム別の記録は無い。要約の記録だけが 1 行増える
      expect(elementRows(table).filter((r) => r["request_id"] === "req-2")).toHaveLength(0);
      expect(elementRows(table)).toHaveLength(elementsBefore);
      expect(summaryRows(table)).toHaveLength(summariesBefore + 1);
      expect(summaryRows(table).filter((r) => r["request_id"] === "req-2")).toHaveLength(1);
      // (3) 冪等キーの行は A の済みの行だけで、B と C のキーの行は無い
      expect(keysOf(table)).toEqual([[IDEM_1, "settled"]]);
    });

    it(`${c.name}: 確定済みのアイテムが無い要求で 1 つのアイテムが失敗すると、失敗したアイテムはその理由、ほかは 409 not_applied（退行しない）`, async () => {
      const { table, deps } = realSetup(c);
      const result = await dispatch(call(c.name, [c.item("acme/a", IDEM_1), c.item(REJECTED, IDEM_2)]), deps);
      expect(itemsOf(result)).toEqual([notApplied, rejected]);
      expect(madeRows(table)).toHaveLength(0);
      expect(table.rows("idempotency")).toHaveLength(0);
    });

    it(`${c.name}: 全部が確定済みのアイテムの送り直しは、各アイテムに確定した結果を返す（退行しない）`, async () => {
      const { table, deps } = realSetup(c);
      const items = [c.item("acme/a", IDEM_1), c.item("acme/b", IDEM_2)];
      const first = await dispatch(call(c.name, items), deps);
      expect(itemsOf(first)).toEqual([
        { ok: true, item: c.ok(1) },
        { ok: true, item: c.ok(2) },
      ]);
      const second = await dispatch(call(c.name, items, { requestId: "req-2" }), deps);
      expect(itemsOf(second)).toEqual(itemsOf(first));
      expect(madeRows(table)).toHaveLength(2);
      expect(elementRows(table).filter((r) => r["request_id"] === "req-2")).toHaveLength(0);
    });
  }

  it("projects.create: 確定済みの A・同じキーで中身の違う B・新しい C を送り直すと、A は確定した結果・B は 422 idempotency_key_reused・C は 409 not_applied（フロントのダミーの API と同じ並び）", async () => {
    const c = cases[0]!;
    const { table, deps } = realSetup(c);
    const a = c.item("acme/a", IDEM_1);
    await dispatch(call(c.name, [a, c.item("acme/b", IDEM_2)]), deps);
    const second = await dispatch(call(c.name, [a, c.item("acme/b-fixed", IDEM_2), c.item("acme/c", IDEM_3)], { requestId: "req-2" }), deps);
    expect(itemsOf(second)).toEqual([{ ok: true, item: c.ok(1) }, { ok: false, status: 422, reason: "idempotency_key_reused" }, notApplied]);
    expect(madeRows(table).map((r) => r["pk"])).toEqual(["MADE#acme/a", "MADE#acme/b"]);
    expect(keysOf(table)).toEqual([
      [IDEM_1, "settled"],
      [IDEM_2, "settled"],
    ]);
  });
});

describe("dispatch: ハンドラーの外へ働きかける前の照らし・外れたときの結果・既にある行", () => {
  it("外へ働きかける直前の要求元の照らしが外れたら、働きかけずに 409 state_mismatch で何も確定しない", async () => {
    const { table, deps } = setup();
    const called: string[] = [];
    const external: Handler = async (item, ctx) => {
      if (!(await ctx.checkRequester())) return { result: { ok: false, status: 409, reason: "state_mismatch" }, writes: [] };
      called.push("cognito");
      return noteHandlers["logins.delete"]!(item, ctx);
    };
    const handlers = withHandler("logins.delete", external);
    const ok = await dispatch(call("logins.delete", [{ cognito_sub: OTHER_SUB, idempotency_key: IDEM_1 }]), { ...deps, handlers });
    expect(itemsOf(ok)).toEqual([{ ok: true, item: { cognito_sub: OTHER_SUB } }]);
    expect(called).toEqual(["cognito"]);
    expect(shapeOf(table.transactions.find((t) => t.every((i) => i.op === "check")) ?? [])).toEqual(["idempotency:check", "users:check", "users:check"]);

    revoke(table);
    // 照らしの後に外へ働きかけたつもりでも、照らしが外れた要素はハンドラーの戻り値によらず確定しない
    const ignoring: Handler = async (item, ctx) => {
      await ctx.checkRequester();
      return noteHandlers["logins.delete"]!(item, ctx);
    };
    table.seed("users", bindingRow(OTHER_SUB));
    const before = table.transactions.length;
    const ng = await dispatch(call("logins.delete", [{ cognito_sub: OTHER_SUB, idempotency_key: IDEM_2 }]), { ...deps, handlers: withHandler("logins.delete", ignoring) });
    expect(itemsOf(ng)).toEqual([{ ok: false, status: 409, reason: "state_mismatch" }]);
    expect(table.row("users", { pk: `COGNITO#${OTHER_SUB}`, sk: "COGNITO" })).toBeDefined();
    expect(table.transactions.slice(before).filter((t) => t.some((i) => i.table === "users" && i.op !== "check"))).toEqual([]);
  });

  it("外へ働きかける印（syncOutbound）を持たない操作のハンドラーが要求元の照らしを呼ぶと、照らしを打たずに要求全体の 503 unavailable で、ログの error は操作の名前だけ", async () => {
    const { table, deps, lines } = setup();
    const outbound: string[] = [];
    const calling: Handler = async (item, ctx) => {
      if (await ctx.checkRequester()) outbound.push("external");
      return noteHandlers["notes.purge"]!(item, ctx);
    };
    const before = table.transactions.length;
    const result = await dispatch(call("notes.purge", [{ project_id: P_A }]), { ...deps, handlers: { ...noteHandlers, "notes.purge": calling } });
    expect(result).toEqual(problem(503, "unavailable"));
    expect(outbound).toEqual([]);
    // 照らしの 2 件だけのトランザクションも、状態の書き込みも打たない（記録の要約の行だけ）
    expect(table.transactions.slice(before).filter((t) => t.some((i) => i.table !== "audit"))).toEqual([]);
    const logged = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged).toContainEqual(expect.objectContaining({ level: "error", msg: "外へ働きかける印を持たない操作のハンドラーが要求元の照らしを呼んだ", operation: "notes.purge" }));
    const text = lines.join("\n");
    for (const value of [OWNER, SUB, SESSION]) expect(text).not.toContain(value);
  });

  it("外へ働きかける印を持たない操作のハンドラーが照らしの例外を握っても、要求全体の 503 unavailable", async () => {
    const { table, deps } = setup();
    const swallowing: Handler = async (item, ctx) => {
      try {
        await ctx.checkRequester();
      } catch {
        // 握って先へ進む誤ったハンドラー
      }
      return noteHandlers["notes.create"]!(item, ctx);
    };
    const before = table.transactions.length;
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "one", idempotency_key: IDEM_1 }]), { ...deps, handlers: { ...noteHandlers, "notes.create": swallowing } });
    expect(result).toEqual(problem(503, "unavailable"));
    expect(stateWrites(table)).toEqual([]);
    expect(table.transactions.slice(before).filter((t) => guardsOf(t).length > 0 && t.every((i) => i.op === "check"))).toEqual([]);
  });

  it("書き込みが外れたら、ハンドラーが置いた操作の契約の失敗の結果を返し、要求元の照らしの外れを先に当てる", async () => {
    const userKey = { pk: `USER#${OWNER}`, sk: "USER" };
    const lastLogin: Handler = async (item) => ({
      result: { ok: true, item: { cognito_sub: (item as { cognito_sub: string }).cognito_sub } },
      writes: [{ table: "users", op: "update", key: userKey, update: [{ kind: "increment", path: "login_count", by: -1 }], condition: cond.ge("login_count", 2), onConflict: "fail" }],
      conflicts: [{ result: { ok: false, status: 409, reason: "last_login" } }],
    });
    const a = setup();
    a.table.seed("users", { ...userKey, schema_version: 1, version: 1, login_count: 1 });
    const handlers = withHandler("logins.delete", lastLogin);
    const one = await dispatch(call("logins.delete", [{ cognito_sub: OTHER_SUB, idempotency_key: IDEM_1 }]), { ...a.deps, handlers });
    expect(one).toEqual({ kind: "items", items: [{ ok: false, status: 409, reason: "last_login" }] });

    const b = setup();
    b.table.seed("users", { ...userKey, schema_version: 1, version: 1, login_count: 1 });
    revoke(b.table);
    const two = await dispatch(call("logins.delete", [{ cognito_sub: OTHER_SUB, idempotency_key: IDEM_1 }]), { ...b.deps, handlers });
    expect(itemsOf(two)).toEqual([{ ok: false, status: 409, reason: "state_mismatch" }]);
  });

  it("操作の契約に無い外れたときの結果は 503 unavailable", async () => {
    const wrong: Handler = async (item, ctx) => ({ ...(await noteHandlers["notes.create"]!(item, ctx)), conflicts: [{ result: { ok: false, status: 409, reason: "last_login" } }] });
    const { deps } = setup({ handlers: withHandler("notes.create", wrong) });
    await expect(dispatch(call("notes.create", [{ project_id: P_A, title: "x", idempotency_key: IDEM_1 }]), deps)).resolves.toEqual(problem(503, "unavailable"));
  });

  it("全部か無かで要素ごとに同じ行を照らす件は 1 件にまとめ、外れたらその行を照らした要素のすべてへ戻す", async () => {
    const projectRow = { pk: `PROJECT#${P_A}`, sk: "PROJECT" };
    const withProject: Handler = async (item, ctx) => {
      const out = await noteHandlers["notes.import"]!(item, ctx);
      return { ...out, writes: [{ table: "projects", op: "check", key: projectRow, condition: cond.eq("state", "active"), onConflict: "state_mismatch" }, ...out.writes] };
    };
    const handlers = withHandler("notes.import", withProject);
    const items = [
      { project_id: P_A, title: "one" },
      { project_id: P_A, title: "two" },
    ];
    const ok = setup({ handlers });
    ok.table.seed("projects", { ...(ok.table.row("projects", projectRow) ?? projectRow), state: "active" });
    expect(itemsOf(await dispatch(call("notes.import", items), ok.deps))).toEqual([
      { ok: true, item: { title: "one" } },
      { ok: true, item: { title: "two" } },
    ]);
    expect(shapeOf(stateWrites(ok.table)[0] ?? []).filter((s) => s === "projects:check")).toHaveLength(1);

    const ng = setup({ handlers });
    ng.table.seed("projects", { ...(ng.table.row("projects", projectRow) ?? projectRow), state: "archived" });
    expect(itemsOf(await dispatch(call("notes.import", items), ng.deps))).toEqual([
      { ok: false, status: 409, reason: "state_mismatch" },
      { ok: false, status: 409, reason: "state_mismatch" },
    ]);
    expect(ng.table.rows("notices")).toHaveLength(0);
  });

  it("全部か無かで確定しなければ、借りた冪等の鍵を手放し、直した送り直しの要素は in_progress にも 422 にもならない", async () => {
    const { table, deps } = setup();
    const items = BULK_ITEMS;
    seedNoteTwo(table);
    const first = await dispatch(call("notes.bulk", items), deps);
    expect(itemsOf(first)).toEqual([
      { ok: false, status: 409, reason: "not_applied" },
      { ok: false, status: 409, reason: "state_mismatch" },
    ]);
    expect(table.rows("idempotency")).toHaveLength(0);
    const fixed = [items[0], { ...items[1], title: "three" }];
    const second = await dispatch(call("notes.bulk", fixed, { requestId: "req-2" }), deps);
    expect(itemsOf(second)).toEqual([
      { ok: true, item: { title: "one" } },
      { ok: true, item: { title: "three" } },
    ]);
  });

  it("全部か無かで借りを手放せなくても、借りの期限の後なら直した中身の送り直しは取り直して確定し、済みの行に直した指紋が残る（#113 の受け入れ条件 1）", async () => {
    const { table, deps } = setup();
    const items = BULK_ITEMS;
    seedNoteTwo(table);
    // 残り時間が足りず、借りを手放せない
    await dispatch(call("notes.bulk", items, { remainingMs: leaseOnlyRemaining(table) }), deps);
    expect(table.rows("idempotency").map((r) => r["state"])).toEqual(["leased", "leased"]);
    const fixed = [items[0], { ...items[1], title: "three" }];
    const later = { ...deps, clock: createClock(() => NOW + IDEMPOTENCY_LEASE_MS) };
    // 借りの期限の前は、中身の違う要素は 422
    expect(itemsOf(await dispatch(call("notes.bulk", fixed, { requestId: "req-2" }), deps)).map((r) => ("reason" in r ? r.reason : null))).toContain("idempotency_key_reused");
    const second = await dispatch(call("notes.bulk", fixed, { requestId: "req-3" }), later);
    expect(itemsOf(second)).toEqual([
      { ok: true, item: { title: "one" } },
      { ok: true, item: { title: "three" } },
    ]);
    expect(table.rows("idempotency").map((r) => r["state"])).toEqual(["settled", "settled"]);
  });

  it("外へ働きかける logins.delete は、借りを残したまま、借りの期限の後に中身の違う送り直しが来ても取り直さず 422 で、外への呼び出しは 2 回目に起きない（#113 の受け入れ条件 4）", async () => {
    const { table, deps } = setup();
    const called: string[] = [];
    const external: Handler = async (item, ctx) => {
      if (!(await ctx.checkRequester())) return { result: { ok: false, status: 409, reason: "state_mismatch" }, writes: [] };
      called.push("cognito");
      // Cognito の呼び出しが失敗したつもりで、要求全体を 503 にする
      throw new TypeError("cognito down");
    };
    const handlers = { ...noteHandlers, "logins.delete": external };
    const item = { cognito_sub: OTHER_SUB, idempotency_key: IDEM_1 };
    expect(await dispatch(call("logins.delete", [item]), { ...deps, handlers })).toEqual(problem(503, "unavailable"));
    expect(called).toEqual(["cognito"]);
    expect(table.rows("idempotency").map((r) => r["state"])).toEqual(["leased"]);

    const later = { ...deps, handlers, clock: createClock(() => NOW + IDEMPOTENCY_LEASE_MS * 10) };
    const second = await dispatch(call("logins.delete", [{ ...item, cognito_sub: SUB }], { requestId: "req-2" }), later);
    expect(itemsOf(second)).toEqual([{ ok: false, status: 422, reason: "idempotency_key_reused" }]);
    expect(called).toEqual(["cognito"]);
    expect(table.rows("idempotency").map((r) => r["state"])).toEqual(["leased"]);
  });

  it("全部か無かで前の要求で確定した要素の送り直しは、ほかの要素が失敗しても確定した結果のまま返す", async () => {
    const { table, deps } = setup();
    const done = { project_id: P_A, title: "one", idempotency_key: IDEM_1 };
    const first = await dispatch(call("notes.bulk", [done]), deps);
    expect(itemsOf(first)).toEqual([{ ok: true, item: { title: "one" } }]);
    seedNoteTwo(table);
    const second = await dispatch(call("notes.bulk", [done, { project_id: P_A, title: "two", idempotency_key: IDEM_2 }], { requestId: "req-2" }), deps);
    expect(itemsOf(second)).toEqual([
      { ok: true, item: { title: "one" } },
      { ok: false, status: 409, reason: "state_mismatch" },
    ]);
  });

  it("return_existing の件が外れたら既にある行の結果を返し、付随する状態の書き込みを確定しない", async () => {
    const eventKey = { pk: `PROJECT#${P_A}`, sk: "EVENT#1" };
    const event: Handler = async (item) => {
      const note = item as { project_id: string; title: string };
      return {
        result: { ok: true, item: { title: note.title } },
        writes: [
          putIfAbsent({ table: "notices", item: { ...eventKey, schema_version: 1, version: 1, title: note.title }, onConflict: "return_existing" }),
          replaceIfVersion({
            table: "notices",
            item: { ...NOTE_KEY(P_A), schema_version: 1, title: note.title },
            version: 1,
            incarnation: NOTE_INCARNATION,
            expect: { version: { kind: "value", value: 1 }, incarnation: { kind: "absent" } },
            onConflict: "version_mismatch",
          }),
        ],
        conflicts: [{ existing: (row) => ({ ok: true, item: { title: String(row?.["title"]) } }) }],
      };
    };
    const { table, deps } = setup({ handlers: withHandler("notes.create", event) });
    table.seed("notices", { ...eventKey, schema_version: 1, version: 1, title: "stored" });
    table.seed("notices", { ...NOTE_KEY(P_A), schema_version: 1, version: 1, title: "before" });
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "again", idempotency_key: IDEM_1 }]), deps);
    expect(itemsOf(result)).toEqual([{ ok: true, item: { title: "stored" } }]);
    expect(table.row("notices", NOTE_KEY(P_A))).toMatchObject({ title: "before", version: 1 });
    expect(table.rows("idempotency")[0]).toMatchObject({ state: "settled", result: { ok: true, item: { title: "stored" } } });
  });

  it("同じ連番の並行の再送で付随する書き込みの版も外れたら、版の違いでなく既にある行の結果を返す", async () => {
    const eventKey = { pk: `PROJECT#${P_A}`, sk: "EVENT#1" };
    const event: Handler = async (item) => {
      const note = item as { project_id: string; title: string };
      return {
        result: { ok: true, item: { title: note.title } },
        writes: [
          putIfAbsent({ table: "notices", item: { ...eventKey, schema_version: 1, version: 1, title: note.title }, onConflict: "return_existing" }),
          replaceIfVersion({
            table: "notices",
            item: { ...NOTE_KEY(P_A), schema_version: 1, title: note.title },
            version: 1,
            incarnation: NOTE_INCARNATION,
            expect: { version: { kind: "value", value: 1 }, incarnation: { kind: "absent" } },
            onConflict: "version_mismatch",
          }),
        ],
        conflicts: [{ existing: (row) => ({ ok: true, item: { title: String(row?.["title"]) } }) }],
      };
    };
    const { table, deps } = setup({ handlers: withHandler("notes.create", event) });
    // 先に確定した要求が事象を足し、付随する行の版も進めた
    table.seed("notices", { ...eventKey, schema_version: 1, version: 1, title: "stored" });
    table.seed("notices", { ...NOTE_KEY(P_A), schema_version: 1, version: 2, title: "stored" });
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "again", idempotency_key: IDEM_1 }]), deps);
    expect(itemsOf(result)).toEqual([{ ok: true, item: { title: "stored" } }]);
    expect(table.row("notices", NOTE_KEY(P_A))).toMatchObject({ title: "stored", version: 2 });
  });

  it("同じ連番の再送でも、要求元の照らしが外れたら既にある行の結果より先に 409 state_mismatch", async () => {
    const eventKey = { pk: `PROJECT#${P_A}`, sk: "EVENT#1" };
    const event: Handler = async (item) => ({
      result: { ok: true, item: { title: (item as { title: string }).title } },
      writes: [putIfAbsent({ table: "notices", item: { ...eventKey, schema_version: 1, version: 1, title: "x" }, onConflict: "return_existing" })],
      conflicts: [{ existing: (row) => ({ ok: true, item: { title: String(row?.["title"]) } }) }],
    });
    const { table, deps } = setup({ handlers: withHandler("notes.create", event) });
    table.seed("notices", { ...eventKey, schema_version: 1, version: 1, title: "stored" });
    revoke(table);
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "again", idempotency_key: IDEM_1 }]), deps);
    expect(itemsOf(result)).toEqual([{ ok: false, status: 409, reason: "state_mismatch" }]);
  });

  it("全部か無かの後始末は要約の記録と応答の時間を食わず、残り時間が足りなければ借りを手放さずに要約を書いて返す", async () => {
    const { table, deps } = setup();
    const items = BULK_ITEMS;
    seedNoteTwo(table);
    const result = await dispatch(call("notes.bulk", items, { remainingMs: leaseOnlyRemaining(table) }), deps);
    expect(itemsOf(result)).toHaveLength(2);
    expect(table.rows("idempotency").map((r) => r["state"])).toEqual(["leased", "leased"]);
    expect(table.transactions.filter((t) => t.some((i) => i.table === "idempotency" && i.op === "delete"))).toHaveLength(0);
    expect(summaryRows(table)).toHaveLength(1);
  });

  it("全部か無かの後始末が残り時間の内に終わらなければ、待たずに要約を書いて返す", async () => {
    const { table, deps } = setup();
    const items = BULK_ITEMS;
    seedNoteTwo(table);
    const hanging: DispatchDeps = {
      ...deps,
      db: {
        ...deps.db,
        transactWrite: (writes) => (writes.some((i) => i.table === "idempotency" && i.op === "delete") ? new Promise<void>(() => {}) : deps.db.transactWrite(writes)),
      },
    };
    const started = Date.now();
    const result = await dispatch(call("notes.bulk", items, { remainingMs: leaseOnlyRemaining(table, 50) }), hanging);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(itemsOf(result)).toHaveLength(2);
    expect(summaryRows(table)).toHaveLength(1);
  });

  it("結果の形に無い鍵は応答に残さない", async () => {
    const { deps } = setup();
    expect(itemsOf(await dispatch(call("notes.peek", [{ project_id: P_A }]), deps))).toEqual([{ ok: true, item: { title: "acme" } }]);
  });
});

describe("dispatch: 要求元の照合と一緒に打つ件（解除の予約、#106）", () => {
  const RESERVATION_KEY = { pk: `USER#${OWNER}`, sk: "LOGIN_DELETE" };
  const MINE = "00000000-0000-7000-8000-000000000001";
  const OTHER = "00000000-0000-7000-8000-000000000002";
  const LEASE_KEY = IDEM_1;
  const BEFORE_NOW = "2026-11-21T03:04:04.000Z";
  const AFTER_NOW = "2026-11-21T03:04:06.000Z";
  const NOW_ISO = new Date(NOW).toISOString();

  const reservationRow = (attemptId: string, leaseUntil: string) => ({ ...RESERVATION_KEY, schema_version: 1, version: 1, attempt_id: attemptId, lease_key: LEASE_KEY, lease_until: leaseUntil });
  // 予約を取る件（行が無いときだけ）
  const reserve: TransactItem = { table: "users", op: "put", key: RESERVATION_KEY, item: reservationRow(MINE, AFTER_NOW), condition: cond.notExists("pk"), onConflict: "state_mismatch" };
  // 別の実行がリースを引き継ぐ件（期限の後だけ）
  const takeOver: TransactItem = { table: "users", op: "update", key: RESERVATION_KEY, update: [{ kind: "set", path: "attempt_id", value: MINE }], condition: cond.lt("lease_until", NOW_ISO), onConflict: "state_mismatch" };
  // 同じ実行がリースを延長する件（attempt_id が同じときだけ）
  const extend: TransactItem = { table: "users", op: "update", key: RESERVATION_KEY, update: [{ kind: "set", path: "lease_until", value: "2026-11-21T03:11:15.000Z" }], condition: cond.eq("attempt_id", MINE), onConflict: "state_mismatch" };

  // logins.delete のハンドラーの代わりに、渡した件で照合して結果を控える
  async function reserving(s: Setup, writes: readonly TransactItem[], over: Partial<OperationCall> = {}) {
    const verdicts: RequesterVerdict[] = [];
    const handler: Handler = async (item, ctx) => {
      verdicts.push(await ctx.checkRequester(writes));
      return { result: { ok: true, item: { cognito_sub: (item as { cognito_sub: string }).cognito_sub } }, writes: [] };
    };
    const result = await dispatch(call("logins.delete", [{ cognito_sub: OTHER_SUB, idempotency_key: IDEM_1 }], over), { ...s.deps, handlers: withHandler("logins.delete", handler) });
    return { result, verdicts };
  }

  const ok = [{ ok: true, item: { cognito_sub: OTHER_SUB } }];
  const isReservation = (i: TransactItem) => i.key.pk === RESERVATION_KEY.pk && i.key.sk === RESERVATION_KEY.sk;
  const reservationTransaction = (table: FakeTable) => table.transactions.find((t) => t.some(isReservation)) ?? [];

  it("要求元の 2 件と予約の件を 1 つのトランザクションで打ち、committed を返す", async () => {
    const s = setup();
    const { result, verdicts } = await reserving(s, [reserve]);
    expect(verdicts).toEqual([{ kind: "committed" }]);
    expect(itemsOf(result)).toEqual(ok);
    expect(shapeOf(reservationTransaction(s.table))).toEqual(["users:put", "users:check", "users:check"]);
    expect(s.table.row("users", RESERVATION_KEY)).toMatchObject({ attempt_id: MINE });
  });

  it("予約の行が先にあれば、write_failed と件の番号を返して何も書かず、要素を state_mismatch にしない", async () => {
    const s = setup();
    s.table.seed("users", reservationRow(OTHER, AFTER_NOW));
    const spare: TransactItem = { table: "users", op: "put", key: { pk: `USER#${OWNER}`, sk: "SPARE" }, item: { pk: `USER#${OWNER}`, sk: "SPARE", schema_version: 1 }, condition: cond.notExists("pk"), onConflict: "state_mismatch" };
    const { result, verdicts } = await reserving(s, [spare, reserve]);
    expect(verdicts).toEqual([{ kind: "write_failed", failed: [1] }]);
    expect(itemsOf(result)).toEqual(ok);
    expect(s.table.row("users", spare.key)).toBeUndefined();
    expect(s.table.row("users", RESERVATION_KEY)).toEqual(reservationRow(OTHER, AFTER_NOW));
  });

  it("条件を満たさなかった件の番号は小さい順に返す", async () => {
    const s = setup();
    s.table.seed("users", reservationRow(OTHER, AFTER_NOW));
    const missing: TransactItem = { table: "users", op: "check", key: { pk: `USER#${OWNER}`, sk: "NONE" }, condition: cond.exists("pk"), onConflict: "state_mismatch" };
    const { verdicts } = await reserving(s, [reserve, missing]);
    expect(verdicts).toEqual([{ kind: "write_failed", failed: [0, 1] }]);
  });

  it("要求元の照合に失敗したら、予約を書かずに requester_failed を返し、要素は 409 state_mismatch", async () => {
    const s = setup();
    revoke(s.table);
    const { result, verdicts } = await reserving(s, [reserve]);
    expect(verdicts).toEqual([{ kind: "requester_failed" }]);
    expect(itemsOf(result)).toEqual([{ ok: false, status: 409, reason: "state_mismatch" }]);
    expect(s.table.row("users", RESERVATION_KEY)).toBeUndefined();
  });

  it("要求元と予約の両方の条件を満たさないときは requester_failed", async () => {
    const s = setup();
    revoke(s.table);
    s.table.seed("users", reservationRow(OTHER, AFTER_NOW));
    const { verdicts } = await reserving(s, [reserve]);
    expect(verdicts).toEqual([{ kind: "requester_failed" }]);
  });

  it("要求元の対応の行と同じ行を指す件は 1 件にまとめ、まとめた件が失敗したら requester_failed", async () => {
    const unbind: TransactItem = { table: "users", op: "delete", key: BINDING_KEY, condition: cond.exists("pk"), onConflict: "state_mismatch" };
    const s = setup();
    const { verdicts } = await reserving(s, [reserve, unbind]);
    expect(verdicts).toEqual([{ kind: "committed" }]);
    expect(shapeOf(reservationTransaction(s.table))).toEqual(["users:put", "users:delete", "users:check"]);
    expect(s.table.row("users", BINDING_KEY)).toBeUndefined();

    // 渡した件の側の条件だけが外れても、まとめた件は要求元の条件を含むため requester_failed
    const t = setup();
    const never: TransactItem = { table: "users", op: "check", key: BINDING_KEY, condition: cond.eq("user_id", CREATED), onConflict: "state_mismatch" };
    const merged = await reserving(t, [never, reserve]);
    expect(merged.verdicts).toEqual([{ kind: "requester_failed" }]);
    expect(t.table.row("users", RESERVATION_KEY)).toBeUndefined();

    // 要求元の条件の側が外れても、渡した書き込みは打たれない
    const u = setup();
    u.table.seed("users", bindingRow(SUB, CREATED));
    const stale = await reserving(u, [unbind]);
    expect(stale.verdicts).toEqual([{ kind: "requester_failed" }]);
    expect(u.table.row("users", BINDING_KEY)).toBeDefined();
  });

  it("別の実行がリースを引き継ぐ件は、lease_until の前なら条件を満たさず、後なら通る", async () => {
    const early = setup();
    early.table.seed("users", reservationRow(OTHER, AFTER_NOW));
    expect((await reserving(early, [takeOver])).verdicts).toEqual([{ kind: "write_failed", failed: [0] }]);
    expect(early.table.row("users", RESERVATION_KEY)).toMatchObject({ attempt_id: OTHER });

    const late = setup();
    late.table.seed("users", reservationRow(OTHER, BEFORE_NOW));
    expect((await reserving(late, [takeOver])).verdicts).toEqual([{ kind: "committed" }]);
    expect(late.table.row("users", RESERVATION_KEY)).toMatchObject({ attempt_id: MINE });
  });

  it("同じ実行がリースを延長する件は期限の前でも通り、attempt_id が違えば冪等キーが同じでも条件を満たさない", async () => {
    const same = setup();
    same.table.seed("users", reservationRow(MINE, AFTER_NOW));
    expect((await reserving(same, [extend])).verdicts).toEqual([{ kind: "committed" }]);

    const different = setup();
    different.table.seed("users", reservationRow(OTHER, AFTER_NOW));
    expect((await reserving(different, [extend])).verdicts).toEqual([{ kind: "write_failed", failed: [0] }]);
    expect(different.table.row("users", RESERVATION_KEY)).toMatchObject({ lease_key: IDEM_1, lease_until: AFTER_NOW });
  });

  it("トランザクションが確定した後に応答を失うと、ハンドラーが例外を握っても 503 で止まり、予約の行は残る", async () => {
    const s = setup();
    const { transactWrite } = s.table.db;
    const db = {
      ...s.table.db,
      async transactWrite(items: readonly TransactItem[]) {
        await transactWrite(items);
        if (items.some(isReservation)) throw Object.assign(new Error("socket hang up"), { name: "TimeoutError" });
      },
    };
    const swallowing: Handler = async (item, ctx) => {
      await ctx.checkRequester([reserve]).catch(() => undefined);
      return noteHandlers["logins.delete"]!(item, ctx);
    };
    const result = await dispatch(call("logins.delete", [{ cognito_sub: OTHER_SUB, idempotency_key: IDEM_1 }]), { ...s.deps, db, handlers: withHandler("logins.delete", swallowing) });
    expect(result).toEqual(problem(503, "unavailable"));
    expect(s.table.row("users", RESERVATION_KEY)).toMatchObject({ attempt_id: MINE });
    expect(s.table.row("users", { pk: `COGNITO#${OTHER_SUB}`, sk: "COGNITO" })).toBeDefined();
  });

  it("渡した件どうしが同じ行を指す組み方の誤りは、何も書かず 503 unavailable", async () => {
    const s = setup();
    const swallowing: Handler = async (item, ctx) => {
      await ctx.checkRequester([reserve, reserve]).catch(() => undefined);
      return noteHandlers["logins.delete"]!(item, ctx);
    };
    const result = await dispatch(call("logins.delete", [{ cognito_sub: OTHER_SUB, idempotency_key: IDEM_1 }]), { ...s.deps, handlers: withHandler("logins.delete", swallowing) });
    expect(result).toEqual(problem(503, "unavailable"));
    expect(s.table.row("users", RESERVATION_KEY)).toBeUndefined();
  });

  it("要求元の件が無い主体では渡した件だけを打ち、渡す件も無ければ打たずに committed", async () => {
    const seen: RequesterVerdict[] = [];
    const note: Handler = async (item, ctx) => {
      const writes = (item as { title: string }).title === "empty" ? [] : [reserve];
      seen.push(await ctx.checkRequester(writes));
      return { result: { ok: false, status: 409, reason: "state_mismatch" }, writes: [] };
    };
    const s = setup({ handlers: withHandler("notes.send", note) });
    const items = (title: string, key: string) => [{ project_id: P_A, title, idempotency_key: key }];
    await dispatch(call("notes.send", items("empty", IDEM_1), { principal: delegate("manage"), channel: "api" }), s.deps);
    expect(s.table.transactions.filter((t) => t.some((i) => i.table === "users"))).toEqual([]);
    await dispatch(call("notes.send", items("full", IDEM_2), { principal: delegate("manage"), channel: "api" }), s.deps);
    expect(seen).toEqual([{ kind: "committed" }, { kind: "committed" }]);
    expect(s.table.transactions.filter((t) => t.some((i) => i.table === "users")).map(shapeOf)).toEqual([["users:put"]]);
  });
});

// 組み直しの作り物: 数の行を強い整合で読み、1 足した行全体を読んだ version と incarnation を条件に rebuild で置き換えるハンドラー。
// raceOn(n) が真の呼び出し（1 から数える）では、読んだ後に並んだ書き手が同じ行へ 1 足して確定したことにする
const counterKey = (name: string) => ({ pk: `PROJECT#${P_A}`, sk: `COUNTER#${name}` });
const counterRow = (name: string, count: number, version: number) => ({ ...counterKey(name), schema_version: 1, version, incarnation: NOTE_INCARNATION, count });

function counting(table: FakeTable, raceOn: (call: number, name: string) => boolean, extra: (name: string) => TransactItem[] = () => []) {
  const calls: string[] = [];
  const handler: Handler = async (item, ctx) => {
    const name = (item as { title: string }).title;
    calls.push(name);
    const raw: StoredRow | null = await ctx.db.get("notices", counterKey(name), true);
    const count = Number(raw?.["count"]);
    const version = Number(raw?.["version"]);
    if (raceOn(calls.filter((n) => n === name).length, name)) table.seed("notices", counterRow(name, count + 1, version + 1));
    return {
      result: { ok: true, item: { title: name } },
      writes: [
        replaceIfVersion({
          table: "notices",
          item: { ...counterKey(name), schema_version: 1, count: count + 1 },
          version,
          incarnation: NOTE_INCARNATION,
          expect: { version: { kind: "value", value: version }, incarnation: { kind: "value", value: NOTE_INCARNATION } },
          onConflict: "rebuild",
        }),
        ...extra(name),
      ],
    };
  };
  return { calls, handler };
}

describe("dispatch: 確定の後の仕事（afterCommit）", () => {
  it("確定した後に 1 回だけ呼び、失敗しても結果を変えない。組み直した回と、確定しなかった要素では呼ばない", async () => {
    const { table, deps, lines } = setup();
    table.seed("notices", counterRow("a", 5, 1));
    const { handler } = counting(table, (n) => n === 1);
    const seen: unknown[] = [];
    const after: Handler = async (item, ctx) => ({
      ...(await handler(item, ctx)),
      afterCommit: async () => {
        seen.push(table.row("notices", counterKey("a"))?.["count"]);
        throw new Error("届かない");
      },
    });
    const run = (handlers: Handler, key: string) => dispatch(call("notes.create", [{ project_id: P_A, title: "a", idempotency_key: key }]), { ...deps, handlers: withHandler("notes.create", handlers) });
    expect(itemsOf(await run(after, IDEM_1))).toEqual([{ ok: true, item: { title: "a" } }]);
    expect(seen).toEqual([7]);
    expect(lines.map((l) => JSON.parse(l))).toContainEqual(expect.objectContaining({ level: "warn", operation: "notes.create", error: "Error" }));
    const refused: Handler = async (item, ctx) => {
      const output = await after(item, ctx);
      return { ...output, writes: output.writes.map((w) => ({ ...w, condition: cond.notExists("pk"), onConflict: "state_mismatch" as const })) };
    };
    expect(itemsOf(await run(refused, IDEM_2))).toMatchObject([{ ok: false, reason: "state_mismatch" }]);
    expect(seen).toEqual([7]);
  });
});

describe("dispatch: 組み直し（rebuild）", () => {
  it("外れた件がどれも rebuild の件なら、ハンドラーを借りた冪等の鍵のまま呼び直し（行を読み直す）、組み直したトランザクションが確定する", async () => {
    const { table, deps } = setup();
    table.seed("notices", counterRow("a", 5, 1));
    const { calls, handler } = counting(table, (n) => n === 1);
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "a", idempotency_key: IDEM_1 }]), { ...deps, handlers: withHandler("notes.create", handler) });
    expect(itemsOf(result)).toEqual([{ ok: true, item: { title: "a" } }]);
    expect(calls).toEqual(["a", "a"]);
    // 並んだ書き手の 1 と、読み直した行に足した 1
    expect(table.row("notices", counterKey("a"))).toMatchObject({ count: 7, version: 3 });
    // 借りは 1 回だけ（借りの version 1 を済みで 2 にした）で、取り直していない
    const [leased] = table.rows("idempotency");
    expect(leased).toMatchObject({ state: "settled", version: 2, owner_request_id: "req-1" });
    expect(table.transactions.filter((t) => t.length === 1 && t[0]?.table === "idempotency")).toHaveLength(1);
    expect(elementRows(table)).toHaveLength(1);
  });

  it(`${DISPATCH_REBUILD_LIMIT} 回目の組み直しで確定し、${DISPATCH_REBUILD_LIMIT + 1} 回目は打たずに要求全体の 503 unavailable で warn を残す`, async () => {
    const ok = setup();
    ok.table.seed("notices", counterRow("a", 0, 1));
    const last = counting(ok.table, (n) => n <= DISPATCH_REBUILD_LIMIT);
    const done = await dispatch(call("notes.create", [{ project_id: P_A, title: "a", idempotency_key: IDEM_1 }]), { ...ok.deps, handlers: withHandler("notes.create", last.handler) });
    expect(itemsOf(done)).toEqual([{ ok: true, item: { title: "a" } }]);
    expect(last.calls).toHaveLength(DISPATCH_REBUILD_LIMIT + 1);

    const ng = setup();
    ng.table.seed("notices", counterRow("a", 0, 1));
    const always = counting(ng.table, () => true);
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "a", idempotency_key: IDEM_1 }]), { ...ng.deps, handlers: withHandler("notes.create", always.handler) });
    expect(result).toEqual(problem(503, "unavailable"));
    expect(always.calls).toHaveLength(DISPATCH_REBUILD_LIMIT + 1);
    expect(elementRows(ng.table)).toHaveLength(0);
    expect(ng.lines.map((l) => JSON.parse(l))).toContainEqual(expect.objectContaining({ level: "warn", rebuilds: DISPATCH_REBUILD_LIMIT }));
  });

  it("組み直しの前に残り時間を照らし、予備の時間を下回れば組み直さずに 503 unavailable", async () => {
    const { table, deps } = setup();
    table.seed("notices", counterRow("a", 0, 1));
    const { calls, handler } = counting(table, () => true);
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "a", idempotency_key: IDEM_1 }], { remainingMs: () => (calls.length === 0 ? DISPATCH_RESERVE_MS : DISPATCH_RESERVE_MS - 1) }), {
      ...deps,
      handlers: withHandler("notes.create", handler),
    });
    expect(result).toEqual(problem(503, "unavailable"));
    expect(calls).toEqual(["a"]);
  });

  it("version_mismatch の件と一緒に外れると組み直さず、409 version_mismatch", async () => {
    const { table, deps } = setup();
    table.seed("notices", counterRow("a", 0, 1));
    table.seed("notices", { ...NOTE_KEY(P_A), schema_version: 1, version: 2, title: "before" });
    const stale = (): TransactItem[] => [
      replaceIfVersion({
        table: "notices",
        item: { ...NOTE_KEY(P_A), schema_version: 1, title: "after" },
        version: 1,
        incarnation: NOTE_INCARNATION,
        expect: { version: { kind: "value", value: 1 }, incarnation: { kind: "absent" } },
        onConflict: "version_mismatch",
      }),
    ];
    const { calls, handler } = counting(table, () => true, stale);
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "a", idempotency_key: IDEM_1 }]), { ...deps, handlers: withHandler("notes.create", handler) });
    expect(itemsOf(result)).toEqual([{ ok: false, status: 409, reason: "version_mismatch" }]);
    expect(calls).toEqual(["a"]);
  });

  it("要求元の照らしと一緒に外れると組み直さず、409 state_mismatch", async () => {
    const { table, deps } = setup();
    table.seed("notices", counterRow("a", 0, 1));
    const { calls, handler } = counting(table, () => {
      revoke(table);
      return true;
    });
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "a", idempotency_key: IDEM_1 }]), { ...deps, handlers: withHandler("notes.create", handler) });
    expect(itemsOf(result)).toEqual([{ ok: false, status: 409, reason: "state_mismatch" }]);
    expect(calls).toEqual(["a"]);
  });

  it("冪等の鍵の済みの行と一緒に外れる（借りを取り直された）と組み直さず、409 in_progress", async () => {
    const { table, deps } = setup();
    table.seed("notices", counterRow("a", 0, 1));
    const { calls, handler } = counting(table, () => {
      // 借りの行を別の要求が取り直した（version が進んだ）
      const [leased] = table.rows("idempotency");
      if (leased !== undefined) table.seed("idempotency", { ...leased, version: Number(leased["version"]) + 1, owner_request_id: "req-other" });
      return true;
    });
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "a", idempotency_key: IDEM_1 }]), { ...deps, handlers: withHandler("notes.create", handler) });
    expect(itemsOf(result)).toEqual([{ ok: false, status: 409, reason: "in_progress" }]);
    expect(calls).toEqual(["a"]);
  });

  it("表が断った理由（ValidationError）と条件の外れが同じ取り消しに並ぶと、組み直さずに 503 unavailable", async () => {
    const { table, deps } = setup();
    table.seed("notices", counterRow("a", 0, 1));
    const { calls, handler } = counting(table, () => {
      table.failNext("invalid_with_conflict");
      return true;
    });
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "a", idempotency_key: IDEM_1 }]), { ...deps, handlers: withHandler("notes.create", handler) });
    expect(result).toEqual(problem(503, "unavailable"));
    expect(calls).toEqual(["a"]);
    expect(table.row("notices", counterKey("a"))).toMatchObject({ count: 1, version: 2 });
  });

  it("全部か無かでは外れた件を返した要素のハンドラーだけを呼び直し、外れていない要素の書き込みはそのまま使う", async () => {
    const { table, deps } = setup();
    table.seed("notices", counterRow("a", 0, 1));
    table.seed("notices", counterRow("b", 0, 1));
    const { calls, handler } = counting(table, (n, name) => name === "b" && n === 1);
    const result = await dispatch(call("notes.import", [{ project_id: P_A, title: "a" }, { project_id: P_A, title: "b" }]), { ...deps, handlers: withHandler("notes.import", handler) });
    expect(itemsOf(result)).toEqual([
      { ok: true, item: { title: "a" } },
      { ok: true, item: { title: "b" } },
    ]);
    expect(calls).toEqual(["a", "b", "b"]);
    expect(table.row("notices", counterKey("a"))).toMatchObject({ count: 1, version: 2 });
    expect(table.row("notices", counterKey("b"))).toMatchObject({ count: 2, version: 3 });
  });
});

describe("dispatch: 冪等の鍵の借りの行", () => {
  it("済みの行は借りの行の version と incarnation を条件に置き換え、全部か無かの手放しも同じ条件で消す", async () => {
    const ok = setup();
    await dispatch(call("notes.create", [{ project_id: P_A, title: "one", idempotency_key: IDEM_1 }]), ok.deps);
    const claimed = ok.table.transactions[0]?.[0]?.item;
    const settle = stateWrites(ok.table)[0]?.find((i) => i.table === "idempotency");
    expect(settle).toMatchObject({
      op: "put",
      item: { state: "settled", version: 2, incarnation: claimed?.["incarnation"] },
      condition: { kind: "and", of: [{ kind: "exists", path: "pk" }, { kind: "cmp", path: "version", value: 1 }, { kind: "cmp", path: "incarnation", value: claimed?.["incarnation"] }] },
    });

    const ng = setup();
    seedNoteTwo(ng.table);
    await dispatch(
      call("notes.bulk", BULK_ITEMS),
      ng.deps,
    );
    // 借りの行の鍵ごとの incarnation
    const leases = new Map(ng.table.transactions.filter((t) => t.length === 1 && t[0]?.table === "idempotency" && t[0].op === "put").map((t) => [t[0]?.key.pk, t[0]?.item?.["incarnation"]]));
    const releases = ng.table.transactions.filter((t) => t.some((i) => i.table === "idempotency" && i.op === "delete")).map((t) => t[0]);
    expect(leases.size).toBe(2);
    expect(releases).toHaveLength(2);
    for (const release of releases) {
      expect(release?.condition).toMatchObject({ kind: "and", of: [{ kind: "exists", path: "pk" }, { kind: "cmp", path: "version", value: 1 }, { kind: "cmp", path: "incarnation", value: leases.get(release?.key.pk) }] });
    }
    expect(ng.table.rows("idempotency")).toHaveLength(0);
  });

  it("手放しは同じ鍵で借り直した行（incarnation の違う行）を消さない", async () => {
    const { table, deps } = setup();
    seedNoteTwo(table);
    // 手放しの前に、借りが表の期限で消えて別の要求が同じ鍵で version 1 から借り直した
    const racing: Handler = async (item, ctx) => {
      const out = await noteHandlers["notes.bulk"]!(item, ctx);
      if ((item as { title: string }).title === "two") {
        for (const row of table.rows("idempotency")) table.seed("idempotency", { ...row, incarnation: "0f1e2d3c-4b5a-4968-8776-655443322110", owner_request_id: "req-other" });
      }
      return out;
    };
    await dispatch(
      call("notes.bulk", BULK_ITEMS),
      { ...deps, handlers: withHandler("notes.bulk", racing) },
    );
    expect(table.rows("idempotency").map((r) => r["owner_request_id"])).toEqual(["req-other", "req-other"]);
  });
});

describe("dispatch: 要約の行", () => {
  it("プロジェクトの区切りに置く要約は、そのプロジェクトで許された要素の対象と結果だけを持つ", async () => {
    const { table, deps } = setup();
    const result = await dispatch(call("notes.get", [{ project_id: P_A }, { project_id: P_B }]), deps);
    expect(itemsOf(result)[1]).toEqual({ ok: false, status: 404, reason: "not_found" });
    const summary = summaryRows(table)[0];
    expect(String(summary?.["pk"])).toContain(P_A);
    expect(JSON.stringify(summary)).not.toContain(P_B);
    expect(summary).toMatchObject({ result: { outcome: "ok", status: 200, reasons: [] } });
  });

  it.each([
    ["ほかの要素と混ざれば、除いて組む", [P_B, P_A], P_A, `PROJECT#${P_A}`],
    ["それだけなら、持ち主の区切りに置く", [P_B], P_B, `USER#${OWNER}`],
  ])("本人にだけ見せる対象は、%s", async (_name, asked, shown, pk) => {
    const { table, deps } = setup();
    const scope: typeof deps.scope = { ...deps.scope, projectOfTarget: async (_op, item) => ({ kind: "project", projectId: P_A, teamId: TEAM_A, ...((item as { project_id: string }).project_id === P_B ? { ownerId: OWNER } : {}) }) };
    // フロントからの成功した読み取りは記録を残さないので、API からの要求で確かめる
    await dispatch({ ...call("notes.get", asked.map((project_id) => ({ project_id }))), channel: "api" }, { ...deps, scope });
    expect(summaryRows(table)).toEqual([expect.objectContaining({ pk, target_ids: [shown] })]);
  });

  it("利用者を作るトランザクションが外れたら、要約は作られなかった利用者の区切りに置かない", async () => {
    const userKey = { pk: `USER#${CREATED}`, sk: "USER" };
    const create: Handler = async () => ({
      result: { ok: true, item: { user_id: CREATED } },
      writes: [putIfAbsent({ table: "users", item: { ...userKey, schema_version: 1, version: 1 }, onConflict: "state_mismatch" })],
      createdUserId: CREATED,
    });
    const { table, deps } = setup({ handlers: withHandler("sessions.create", create) });
    table.seed("users", { ...userKey, schema_version: 1, version: 1 });
    const newcomer: Principal = { kind: "newcomer", login: { cognitoSub: "acme-new", username: "acme-new", sessionId: "jti-new", idp: "google", subject: "s", authTime: AUTH_TIME, accountLabel: null, emailVerified: false } };
    const result = await dispatch(call("sessions.create", [{ idempotency_key: IDEM_1 }], { principal: newcomer }), deps);
    expect(itemsOf(result)).toEqual([{ ok: false, status: 409, reason: "state_mismatch" }]);
    expect(summaryRows(table).map((r) => (r["actor"] as Record<string, unknown>)["kind"])).toEqual(["newcomer"]);
    expect(JSON.stringify(summaryRows(table))).not.toContain(CREATED);
  });

  it("表に無い HTTP の経路は 404 を返す前に、操作の無い要約の行を 1 件書く", async () => {
    const { table, deps } = setup();
    const read = readHttpCall(httpEvent("/v1/nothing", "[]", HUMAN_TOKEN), () => 10_000);
    if ("kind" in read) throw new Error("呼び出しに読めない");
    expect(await dispatch(read, deps)).toEqual(problem(404, null));
    expect(summaryRows(table)).toHaveLength(1);
    expect(summaryRows(table)[0]).toMatchObject({ operation: "", result: { outcome: "rejected", status: 404 } });
  });
});

describe("dispatch: ログ", () => {
  it("すべて済んだ要求は、終わりの 1 行だけを出す（#2710）", async () => {
    const { deps, lines } = setup();
    await dispatch(call("notes.get", [{ project_id: P_A }], viaToken(HUMAN_TOKEN)), deps);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([{ msg: "要求を終えた", outcome: "ok" }]);
  });

  it("断った要素があれば、終わりの行の前に、断った数と理由を出す（#2710）", async () => {
    const { deps, lines } = setup();
    await dispatch(call("notes.get", [{ project_id: "prj_01890000-0000-7000-8000-0000000000ff" }]), deps);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([{ msg: "認可を判定した", denied: 1, reasons: ["not_found"] }, { msg: "要求を終えた", outcome: "partial" }]);
  });

  it("要求の終わりに 1 行を出し、要素の中身と token を出さない", async () => {
    const { deps, lines } = setup();
    await dispatch(call("notes.get", [{ project_id: P_A }], viaToken(DELEGATION_TOKEN, "api")), deps);
    const last = JSON.parse(lines.at(-1) ?? "{}");
    expect(last).toMatchObject({ level: "info", msg: "要求を終えた", endpoint: "user", channel: "api", [F.operation]: "notes.get", [F.access]: "read", items: 1, principal: "delegation", [F.outcome]: "ok", [F.status]: 200, [F.readUnits]: expect.any(Number) });
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).not.toContain(P_A);
  });

  it("要求の終わりの行に、書いた量の合計と、テーブルと行の種類ごとの内訳を出す（#3522）", async () => {
    const writing: Handler = async () => {
      addWrites([{ table: "local", op: "delete", key: { pk: `MACHINE#${P_A}`, sk: `QUEUE#${P_A}` }, condition: { kind: "exists", path: "pk" }, onConflict: "fail" }], 13, 1);
      return { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
    };
    const { deps, lines } = setup({ handlers: withHandler("notes.get", writing) });
    await dispatch(call("notes.get", [{ project_id: P_A }]), deps);
    expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({ [F.writeUnits]: 13, [F.writeTables]: { local: 13 }, write_rows: { local: { QUEUE: 13 } } });
    expect(lines.at(-1)).not.toContain(P_A);
  });

  it.each([
    ["ふつうの量なら info で", HEAVY_READ_UNITS - 1, { level: "info" }],
    ["多すぎれば warn と印で", HEAVY_READ_UNITS, { level: "warn", heavy_read: true }],
  ])("要求の終わりの行に、読んだ量を%s出す（#2123）", async (_name, units, expected) => {
    const reading: Handler = async () => {
      addReadUnits(units);
      return { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
    };
    const { deps, lines } = setup({ handlers: withHandler("notes.get", reading) });
    await dispatch(call("notes.get", [{ project_id: P_A }]), deps);
    expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({ msg: "要求を終えた", operation: "notes.get", read_units: units, ...expected });
  });

  it.each([
    ["残さない操作では出さない", [], undefined],
    ["1 つならその名前", ["active", "active"], "active"],
    ["要素ごとに違えば mixed", ["active", "ended"], "mixed"],
  ])("要求の終わりの行の読み方は、%s（#3324）", async (_name, readings, expected) => {
    const reading: Handler = async () => {
      for (const name of readings) noteReading(name);
      return { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
    };
    const { deps, lines } = setup({ handlers: withHandler("notes.get", reading) });
    await dispatch(call("notes.get", [{ project_id: P_A }]), deps);
    expect(JSON.parse(lines.at(-1) ?? "{}")[F.reading]).toBe(expected);
  });

  it("想定しない失敗の要求の終わりは error で、例外の名前と要求の ID を出す", async () => {
    const boom: Handler = async () => {
      throw new RangeError("bug");
    };
    const { deps, lines } = setup({ handlers: withHandler("notes.get", boom) });
    await dispatch(call("notes.get", [{ project_id: P_A }]), deps);
    expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({ level: "error", msg: "要求を終えた", status: 503, request_id: "req-1" });
  });
});

describe("dispatch: 実行の ID と、結果を確定しない戻り値（#106）", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  // ハンドラーの受けた実行の ID を控える（中身は counting か渡したハンドラー）
  function recording(inner: Handler) {
    const { log: ids, handler } = recordingHandler(inner, (_item, ctx) => ctx.attemptId);
    return { ids, handler };
  }

  it("ハンドラーは UUID の形の attemptId を受け、同じ要求の次のアイテムでは別の値になる", async () => {
    const s = setup();
    const { ids, handler } = recording(noteHandlers["notes.create"]!);
    const items = [
      { project_id: P_A, title: "a", idempotency_key: IDEM_1 },
      { project_id: P_A, title: "b", idempotency_key: IDEM_2 },
    ];
    await dispatch(call("notes.create", items), { ...s.deps, handlers: withHandler("notes.create", handler) });
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(id).toMatch(UUID);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("組み直しの呼び直しでは同じ attemptId を渡す（アイテムごとの操作）", async () => {
    const s = setup();
    s.table.seed("notices", counterRow("a", 5, 1));
    const counter = counting(s.table, (n) => n === 1);
    const { ids, handler } = recording(counter.handler);
    const result = await dispatch(call("notes.create", [{ project_id: P_A, title: "a", idempotency_key: IDEM_1 }]), { ...s.deps, handlers: withHandler("notes.create", handler) });
    expect(itemsOf(result)).toEqual([{ ok: true, item: { title: "a" } }]);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  it("組み直しの呼び直しでは同じ attemptId を渡す（全部か無かの操作）", async () => {
    const s = setup();
    s.table.seed("notices", counterRow("a", 5, 1));
    s.table.seed("notices", counterRow("b", 5, 1));
    const counter = counting(s.table, (n, name) => n === 1 && name === "a");
    const { log: seen, handler } = recordingHandler(counter.handler, (item, ctx): [string, string] => [(item as { title: string }).title, ctx.attemptId]);
    const result = await dispatch(call("notes.import", [{ project_id: P_A, title: "a" }, { project_id: P_A, title: "b" }]), { ...s.deps, handlers: withHandler("notes.import", handler) });
    expect(itemsOf(result)).toEqual([{ ok: true, item: { title: "a" } }, { ok: true, item: { title: "b" } }]);
    const of = (name: string) => seen.filter(([n]) => n === name).map(([, id]) => id);
    expect(of("a")).toHaveLength(2);
    expect(of("a")[1]).toBe(of("a")[0]);
    expect(of("b")[0]).not.toBe(of("a")[0]);
  });

  it("unsettled の戻り値は 409 in_progress で、ハンドラーの書き込みも冪等キーの済みの行も書かず、リースの期限の後の送り直しでハンドラーがもう一度呼ばれる", async () => {
    const s = setup();
    let now = NOW;
    const deps = { ...s.deps, clock: createClock(() => now) };
    let unsettled = true;
    const ids: string[] = [];
    const handler: Handler = async (item, ctx) => {
      ids.push(ctx.attemptId);
      const title = (item as { title: string }).title;
      const writes = [putIfAbsent({ table: "notices", item: { ...NOTE_KEY(P_A), schema_version: 1, title }, onConflict: "state_mismatch" })];
      // 結果の形に合わない値を置いても、unsettled なら形を照らさない
      return unsettled ? { result: { ok: true, item: { nope: 1 } }, writes, unsettled: true } : { result: { ok: true, item: { title } }, writes };
    };
    const item = { project_id: P_A, title: "a", idempotency_key: IDEM_1 };
    const first = await dispatch(call("notes.create", [item]), { ...deps, handlers: withHandler("notes.create", handler) });
    expect(itemsOf(first)).toEqual([{ ok: false, status: 409, reason: "in_progress" }]);
    expect(stateWrites(s.table)).toEqual([]);
    expect(elementRows(s.table)).toEqual([]);
    // 冪等キーのリースは解放せず、済みの行にもしない
    expect(s.table.rows("idempotency")).toEqual([expect.objectContaining({ state: "leased" })]);

    // リースの期限の前の送り直しは、ハンドラーを呼ばずに 409 in_progress
    const early = await dispatch(call("notes.create", [item]), { ...deps, handlers: withHandler("notes.create", handler) });
    expect(itemsOf(early)).toEqual([{ ok: false, status: 409, reason: "in_progress" }]);
    expect(ids).toHaveLength(1);

    // リースの期限の後の送り直しはハンドラーがもう一度呼ばれ、別の attemptId を受ける
    now = NOW + IDEMPOTENCY_LEASE_MS + 1;
    unsettled = false;
    const late = await dispatch(call("notes.create", [item]), { ...deps, handlers: withHandler("notes.create", handler) });
    expect(itemsOf(late)).toEqual([{ ok: true, item: { title: "a" } }]);
    expect(ids).toHaveLength(2);
    expect(ids[1]).not.toBe(ids[0]);
    expect(stateWrites(s.table)).toHaveLength(1);
    expect(s.table.rows("idempotency")).toEqual([expect.objectContaining({ state: "settled" })]);
  });
});

describe("dispatch: 結果の照会（result_only、#158）", () => {
  const ITEM = { cognito_sub: OTHER_SUB, idempotency_key: IDEM_1 };
  const LOOKUP = { ...ITEM, result_only: true };
  const SUCCESS = { ok: true, item: { cognito_sub: OTHER_SUB } };
  const UNKNOWN = { ok: false, status: 409, reason: "result_unknown" };
  const IN_PROGRESS = { ok: false, status: 409, reason: "in_progress" };
  const TTL_MS = IDEMPOTENCY_TTL_SECONDS * 1000;

  // 時計を進められる setup。calls はハンドラー（外へ働きかける側）を呼んだ回数を持つ
  function lookupSetup(inner: Handler = noteHandlers["logins.delete"]!) {
    const s = setup();
    const time = { now: NOW };
    const { log: calls, handler } = recordingHandler(inner, (item) => item);
    const deps: DispatchDeps = { ...s.deps, clock: createClock(() => time.now), handlers: withHandler("logins.delete", handler) };
    const send = async (item: unknown) => itemsOf(await dispatch(call("logins.delete", [item]), deps));
    return { ...s, deps, time, calls, send };
  }

  // 照会を打ち、状態の行と冪等キーの行を書かず、ハンドラーを呼ばず、要求の要約の行だけを書くことを照らして、アイテムの結果を返す。
  // 1 分のうちに同じ失敗が続いた照会は件数にまとめるので、added に 0 を渡す
  async function lookUp(s: ReturnType<typeof lookupSetup>, item: unknown = LOOKUP, added = 1) {
    const state = () => ({ users: s.table.rows("users"), idempotency: s.table.rows("idempotency") });
    const before = structuredClone(state());
    const transactions = s.table.transactions.length;
    const called = s.calls.length;
    const summaries = summaryRows(s.table).length;
    const elements = elementRows(s.table).length;
    const result = await s.send(item);
    expect(state()).toEqual(before);
    expect(s.table.transactions.slice(transactions).flat().filter((i) => i.table !== "audit")).toEqual([]);
    expect(s.calls).toHaveLength(called);
    expect(summaryRows(s.table)).toHaveLength(summaries + added);
    expect(elementRows(s.table)).toHaveLength(elements);
    return result;
  }

  it("1 回目の送信はハンドラーを呼んで解除し、項目の有無だけが違う照会は 1 回目の成功を返す", async () => {
    const s = lookupSetup();
    expect(await s.send(ITEM)).toEqual([SUCCESS]);
    expect(s.calls).toHaveLength(1);
    expect(s.table.row("users", { pk: `COGNITO#${OTHER_SUB}`, sk: "COGNITO" })).toBeUndefined();
    expect(await lookUp(s)).toEqual([SUCCESS]);
  });

  it("保存済みのアイテムの失敗は、照会にもその失敗を返す", async () => {
    const failed = { ok: false, status: 409, reason: "login_delete_in_progress" };
    const s = lookupSetup(async () => ({ result: failed, writes: [] }));
    expect(await s.send(ITEM)).toEqual([failed]);
    expect(await lookUp(s, LOOKUP, 0)).toEqual([failed]);
  });

  it("冪等キーの行が無い照会は 409 result_unknown で、解除を実行せず、要約の行に理由を残す", async () => {
    const s = lookupSetup();
    expect(await lookUp(s)).toEqual([UNKNOWN]);
    expect(s.calls).toEqual([]);
    expect(s.table.rows("idempotency")).toEqual([]);
    expect(summaryRows(s.table)[0]).toMatchObject({ operation: "logins.delete", result: { outcome: "partial", status: 200, reasons: ["result_unknown"] } });
  });

  // 1 回目が結果を保存せずに終わる 2 つの形（結果を確定しない戻り値と、外へ働きかけた後の失敗）。added は、照会の 409 が 1 回目の結果の続きでなければ 1
  it.each<[string, Handler, number]>([
    ["結果を確定しない戻り値", async () => ({ result: SUCCESS, writes: [], unsettled: true }), 0],
    [
      "503 で終わる例外",
      async () => {
        throw new TypeError("cognito");
      },
      1,
    ],
  ])("1 回目が%sの照会は、リースの期限の前は 409 in_progress、後は 409 result_unknown で、リースを取り直さない", async (_, inner, added) => {
    const s = lookupSetup(inner);
    await s.send(ITEM);
    s.time.now = NOW + IDEMPOTENCY_LEASE_MS - 1;
    expect(await lookUp(s, LOOKUP, added)).toEqual([IN_PROGRESS]);
    s.time.now = NOW + IDEMPOTENCY_LEASE_MS;
    expect(await lookUp(s)).toEqual([UNKNOWN]);
    expect(s.calls).toHaveLength(1);
  });

  it("保持期限の前の照会は保存済みの結果を返し、後の照会は 409 result_unknown。1 回目の送信は期限の後も解除を実行する", async () => {
    const s = lookupSetup();
    await s.send(ITEM);
    s.time.now = NOW + TTL_MS - 1;
    expect(await lookUp(s)).toEqual([SUCCESS]);
    expect(await s.send(ITEM)).toEqual([SUCCESS]);
    expect(s.calls).toHaveLength(1);

    s.time.now = NOW + TTL_MS;
    s.table.seed("users", bindingRow(OTHER_SUB));
    expect(await lookUp(s)).toEqual([UNKNOWN]);
    // result_only の無い要求は照会にならず、期限を過ぎた行を取り直してハンドラーを呼ぶ
    expect(await s.send(ITEM)).toEqual([SUCCESS]);
    expect(s.calls).toHaveLength(2);
    expect(s.table.row("users", { pk: `COGNITO#${OTHER_SUB}`, sk: "COGNITO" })).toBeUndefined();
  });

  it("保存済みの結果が無い行は、保持期限の後の照会も 409 result_unknown で解除を実行しない", async () => {
    const s = lookupSetup(async () => ({ result: SUCCESS, writes: [], unsettled: true }));
    await s.send(ITEM);
    s.time.now = NOW + TTL_MS;
    expect(await lookUp(s)).toEqual([UNKNOWN]);
    expect(s.calls).toHaveLength(1);
  });

  it("解除する対象の違う照会は 422 idempotency_key_reused", async () => {
    const s = lookupSetup();
    await s.send(ITEM);
    expect(await lookUp(s, { ...LOOKUP, cognito_sub: SUB })).toEqual([{ ok: false, status: 422, reason: "idempotency_key_reused" }]);
  });

  it("冪等キーの行を読めない照会は要求全体の 503 unavailable で、解除を実行しない", async () => {
    const s = lookupSetup();
    const db = tappedGet(s.deps.db, (table) => {
      if (table === "idempotency") throw new Error("unavailable");
    });
    await expect(dispatch(call("logins.delete", [LOOKUP]), { ...s.deps, db })).resolves.toEqual(problem(503, "unavailable"));
    expect(s.calls).toEqual([]);
    expect(s.table.rows("idempotency")).toEqual([]);
  });
});
