import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type AuditRow, auditCodec } from "@nd-factory/contracts/rows/audit";
import { machineCodec, type MachineRow, sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import { projectCodec } from "@nd-factory/contracts/rows/projects";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { cognitoSubjectCodec, delegationCodec, userCodec } from "@nd-factory/contracts/rows/users";
import { TABLES } from "@nd-factory/contracts/tables";
import type { AuthSetup, Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import { AUDIT_RETENTION_DAYS } from "@nd-factory/core/audit";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { fakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { createExpiryHandler } from "../../src/entries/expiry.ts";
import { createAuditHandlers } from "../../src/modules/audit/index.ts";
import { createProjectHandlers } from "../../src/modules/projects/index.ts";

// 振り分け（認可・確定・記録の行）と本物のハンドラーを、偽の表の上で動かす

const T0 = Date.parse("2026-12-10T03:04:05.000Z");
const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const uuid = (n: number) => `01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}`;
const id = <K extends "usr" | "team" | "prj" | "dlg" | "mch" | "ses">(kind: K, n: number) => `${kind}_${uuid(n)}` as Id<K>;
const [OWNER, MEMBER, OUTSIDER] = [id("usr", 1), id("usr", 2), id("usr", 3)];
const [TEAM, OTHER_TEAM, NO_TEAM] = [id("team", 1), id("team", 2), id("team", 0xdead)];
const [WEB, API, OTHER, NO_PROJECT] = [id("prj", 1), id("prj", 2), id("prj", 3), id("prj", 0xdead)];
const NOT_FOUND = { ok: false, status: 404, reason: "not_found" };

const human = (userId: Id<"usr">): Principal => ({ kind: "human", userId, cognitoSub: `sub-${userId}`, sessionId: "session-1", boundAuthTime: AT, authTime: 1 });
const delegation = (userId: Id<"usr">, projectIds: Id<"prj">[], clientName = "acme-agent"): Principal => ({ kind: "delegation", userId, delegationId: id("dlg", 9), scope: { projectIds, operations: "manage" }, clientName });
const humanActor = (userId: string) => ({ kind: "human", user_id: userId });
// 記録の委任の主体は委任の ID までで、クライアントの名前を持たない（名前は委任の行から引く）
const delegationActor = (userId: string) => ({ kind: "delegation", user_id: userId, delegation_id: id("dlg", 9) });

const missionActor = (userId: string, n: number) => ({ kind: "mission", user_id: userId, session_id: id("ses", n) });

type View = { record_id: string; occurred_at: string; actor: Record<string, unknown>; entry: string; operation: string; target: string | null; secret_name?: string; result: Record<string, unknown> };
type Reply = { ok: true; items: View[]; next_cursor: string | null };

const LIST = OPERATIONS.find((op) => op.name === "audit_records.list")!;

function world() {
  const table = fakeTable();
  const clock = createClock(() => T0);
  const lines: string[] = [];
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, (line) => lines.push(line));
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: { ...createAuditHandlers(), ...createProjectHandlers({ clock, github: null, webOrigin: "https://app.example.com", visibleProjects: async () => [], isPrivateRepository: async () => false }) },
    scope: createApiScope(table.db),
    auth: {} as AuthSetup,
    db: table.db,
    clock,
    log,
  };
  const base = { schema_version: 1, version: 1, incarnation: INC } as const;
  for (const [teamId, userId, role] of [[TEAM, OWNER, "owner"], [TEAM, MEMBER, "member"], [OTHER_TEAM, OUTSIDER, "owner"]] as const) {
    table.seed("teams", writeRow(seatCodec, { ...base, team_id: teamId, user_id: userId, role, added_at: AT }));
    table.seed("users", writeRow(userCodec, { ...base, user_id: userId, display_name: `name-${role}`, language: "ja", time_zone: "Asia/Tokyo", login_count: 1, created_at: AT }));
    table.seed("users", writeRow(cognitoSubjectCodec, { ...base, cognito_sub: `sub-${userId}`, cognito_username: `google_${userId}`, idp: "google", subject: userId, user_id: userId, bound_auth_time: AT }));
  }
  // 委任の行。委任の名前は記録でなくここから引く
  const seedDelegation = (userId: Id<"usr">, clientName: string) =>
    table.seed("users", writeRow(delegationCodec, { ...base, delegation_id: id("dlg", 9), user_id: userId, client_name: clientName, scope_project_ids: [WEB, API], scope_kind: "manage", secret_sha256: "0".repeat(64), expires_at: AT, created_at: AT }));
  for (const userId of [OWNER, MEMBER]) seedDelegation(userId, "acme-agent");
  table.setIndex("teams", "user-seats", table.rows("teams").map(({ sk, user_id, team_id, role }) => ({ sk, user_id, team_id, role })));
  for (const [projectId, teamId] of [[WEB, TEAM], [API, TEAM], [OTHER, OTHER_TEAM]] as const) {
    table.seed(
      "projects",
      writeRow(projectCodec, {
        ...base,
        project_id: projectId,
        name: `acme-${projectId.at(-1)}`,
        current_team_id: teamId,
        current_assign_id: uuid(7),
        running_sprints: 0,
        gh_token_generation: 0,
        created_at: AT,
      }),
    );
  }
  table.setIndex("projects", "team-projects", table.rows("projects").map(({ current_team_id, project_id }) => ({ current_team_id, project_id })));

  // 持ち主のマシンと、その下のミッションのセッション
  const seedSession = (userId: Id<"usr">, n: number, over: { machine?: number; short_id?: number } = {}) => {
    const machineId = id("mch", over.machine ?? 1);
    table.seed("local", writeRow(machineCodec, { ...base, user_id: userId, machine_id: machineId, name: "acme-pc", fingerprint: "fp", token_sha256: { current: "a".repeat(64), retired: [] }, recent_jtis: [], state: "online", created_at: AT, last_heartbeat_at: AT } as MachineRow));
    table.seed("local", writeRow(sessionContainerCodec, { ...base, machine_id: machineId, session_id: id("ses", n), project_id: WEB, team_id: TEAM, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT, ...(over.short_id === undefined ? {} : { short_id: over.short_id }) }));
  };

  let seq = 0;
  // n 分に起きた記録を 1 行置く
  const seed = (minute: number, over: Partial<AuditRow> = {}) => {
    seq += 1;
    const at = new Date(Date.parse(AT) + minute * 60_000).toISOString();
    const row = { schema_version: 1, audit_id: `aud_${uuid(seq)}`, request_id: "req-0", at, actor: humanActor(OWNER), channel: "screen", operation: "projects.update", target_ids: [], project_id: WEB, result: { outcome: "ok", status: 200, reasons: [] }, expire_at: 1_900_000_000, ...over } as AuditRow;
    table.seed("audit", writeRow(auditCodec, row));
    return row.audit_id;
  };
  const call = async (principal: Principal, operation: string, item: object): Promise<unknown> => {
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal, items: [item], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    return result.kind === "items" ? result.items[0] : result;
  };
  const list = async (principal: Principal, item: object = {}): Promise<Reply> => {
    const reply = await call(principal, "audit_records.list", { team_id: TEAM, ...item });
    // 応答は、操作の表の結果の形のまま（形の外の項目を持たない）
    expect(LIST.result.safeParse(reply).error).toBeUndefined();
    return reply as Reply;
  };
  const ids = async (principal: Principal, item: object = {}) => (await list(principal, item)).items.map((r) => r.record_id);
  return { table, clock, log, lines, seed, seedDelegation, seedSession, call, list, ids };
}

describe("委任の行が期限で消えた後も、残っている記録から名前を引ける（#3344）", () => {
  const DAY = 86_400_000;
  // 記録を 90 日にした版が届いた時刻。前に作った委任の記録は 1 年、後は 90 日残る
  const SINCE = "2026-06-01T00:00:00.000Z";

  it.each([
    ["届く前に作った委任（記録は 1 年）", { created_at: "2025-12-20T00:00:00.000Z", expires_at: "2026-01-10T00:00:00.000Z" }, 365],
    ["届いた後に作った委任（記録は 90 日）", { created_at: "2026-08-01T00:00:00.000Z", expires_at: "2026-09-20T00:00:00.000Z" }, AUDIT_RETENTION_DAYS],
    ["届いた後に作り、期限の前に取り消した委任", { created_at: "2026-08-01T00:00:00.000Z", expires_at: "2027-08-01T00:00:00.000Z", revoked_at: "2026-09-20T00:00:00.000Z" }, AUDIT_RETENTION_DAYS],
  ])("%s", async (_name, times, recordDays) => {
    const w = world();
    const key = { pk: `USER#${MEMBER}`, sk: `DELEGATION#${id("dlg", 9)}` };
    w.table.seed("users", { ...w.table.row("users", key), ...times });
    // 委任が使えた最後の時刻の記録
    const last = Date.parse((times as { revoked_at?: string }).revoked_at ?? times.expires_at) - 1;
    const record = w.seed(0, { at: new Date(last).toISOString(), actor: delegationActor(MEMBER), expire_at: Math.floor((last + recordDays * DAY) / 1000) });
    const run = createExpiryHandler({ db: w.table.db, clock: w.clock, log: w.log, tables: TABLES, stableReads: Number.POSITIVE_INFINITY, reinvoke: async () => {} });
    await run({ purpose: "users", expiry_id: "0b6e3c2a-5d4f-4a1b-9c8d-7e6f5a4b3c2d", apply: true, short_records_since: SINCE }, { getRemainingTimeInMillis: () => 60_000 });

    const expiryOf = (table: "users" | "audit") => w.table.rows(table).find((r) => (table === "audit" ? r["audit_id"] === record : r["sk"] === key.sk && r["pk"] === key.pk))?.["expire_at"] as number;
    // 記録が今も残り、委任の行はその記録より先に消えない
    expect(expiryOf("audit") * 1000).toBeGreaterThan(T0);
    expect(expiryOf("users")).toBeGreaterThanOrEqual(expiryOf("audit"));
    // TTL が、期限の過ぎた行を消した後
    for (const row of w.table.rows("users").filter((r) => typeof r["expire_at"] === "number" && r["expire_at"] * 1000 <= T0)) w.table.remove("users", { pk: String(row["pk"]), sk: String(row["sk"]) });
    const { items } = await w.list(human(OWNER));
    expect(items.map((r) => [r.record_id, r.actor["client_name"]])).toEqual([[record, "acme-agent"]]);
  });
});

describe("操作の記録を読む（S11-1）", () => {
  it("プロジェクトでの操作を、だれが・いつ・どの入口から・何をしたかで読める。要約の行と要素の行は 1 件になる", async () => {
    const w = world();
    expect(await w.call(human(OWNER), "projects.update", { project_id: WEB, name: "acme-new", version: 1 })).toMatchObject({ ok: true });
    expect(w.table.rows("audit")).toHaveLength(2);
    const { items, next_cursor: next } = await w.list(human(OWNER));
    expect(next).toBeNull();
    expect(items).toEqual([
      {
        record_id: expect.stringMatching(/^aud_/),
        occurred_at: new Date(T0).toISOString(),
        actor: { kind: "human", user_id: OWNER, display_name: "name-owner" },
        entry: "screen",
        operation: "projects.update",
        target: WEB,
        developer_mode: null,
        result: { outcome: "ok", status: 200, reasons: [] },
      },
    ]);
  });

  it("チームのプロジェクトをまたいで新しい順に返し、委任・主体の決まらない記録・入口の名前をフロントの形にする", async () => {
    const w = world();
    const oldest = w.seed(1, { project_id: API, actor: { kind: "runner", project_id: API }, channel: "patrol" });
    const middle = w.seed(2, { actor: delegationActor(MEMBER), channel: "mcp" });
    const newest = w.seed(3, { project_id: API });
    const { items } = await w.list(human(OWNER));
    expect(items.map((r) => r.record_id)).toEqual([newest, middle, oldest]);
    expect(items[1]).toMatchObject({ entry: "mcp", actor: { kind: "delegation", user_id: MEMBER, display_name: "name-member", delegation_id: id("dlg", 9), client_name: "acme-agent" } });
    expect(items[2]).toMatchObject({ entry: "scheduled", actor: { kind: "system" } });
  });

  it("ミッションのセッションの AI の記録は、利用者とセッションの番号を返す。どのマシンのセッションでも引く", async () => {
    const w = world();
    w.seedSession(OWNER, 1, { machine: 1, short_id: 12 });
    w.seedSession(OWNER, 2, { machine: 2, short_id: 13 });
    w.seed(1, { actor: missionActor(OWNER, 1), channel: "mcp" });
    w.seed(2, { actor: missionActor(OWNER, 2), channel: "api" });
    const { items } = await w.list(human(OWNER));
    const actor = { kind: "mission", user_id: OWNER, display_name: "name-owner" };
    expect(items.map((r) => [r.actor, r.entry])).toEqual([
      [{ ...actor, session_short_id: 13 }, "api"],
      [{ ...actor, session_short_id: 12 }, "mcp"],
    ]);
  });

  it("ミッションのセッションが消えたか、番号が無いか、ほかの人のものなら、番号を null にして返す", async () => {
    const w = world();
    w.seedSession(OWNER, 1);
    w.seedSession(MEMBER, 2, { machine: 2, short_id: 5 });
    for (const [minute, n] of [[1, 1], [2, 2], [3, 3]] as const) w.seed(minute, { actor: missionActor(OWNER, n) });
    const { items } = await w.list(human(OWNER));
    expect(items.map((r) => r.actor)).toEqual(items.map(() => ({ kind: "mission", user_id: OWNER, display_name: "name-owner", session_short_id: null })));
    expect(items).toHaveLength(3);
  });

  it("件数にまとめた行は件数を返し、件数の無い行は件数の項目を持たない（#3342）", async () => {
    const w = world();
    w.seed(1);
    const counted = w.seed(2, { operation: "approvals.list", count: 60, result: { outcome: "rejected", status: 403, reasons: ["role_insufficient"] } });
    const { items } = await w.list(human(OWNER));
    expect(items[0]).toMatchObject({ record_id: counted, count: 60, result: { outcome: "rejected", status: 403, reasons: ["role_insufficient"] } });
    expect(items).toHaveLength(2);
    expect(items[1]).not.toHaveProperty("count");
  });

  it("廃止したスプリントの操作の前の記録も、操作の名前と結果のまま読める（#632）", async () => {
    const w = world();
    const auditId = w.seed(1, { operation: "sprints.create", target_ids: [`spr_${uuid(0x77)}`] });
    expect((await w.list(human(OWNER))).items).toEqual([expect.objectContaining({ record_id: auditId, operation: "sprints.create", target: `spr_${uuid(0x77)}`, result: { outcome: "ok", status: 200, reasons: [] } })]);
  });

  it("複数のプロジェクトへの要求は、要素の行から 1 件に組む", async () => {
    const w = world();
    const auditId = w.seed(1, { item_index: 0 });
    w.seed(1, { item_index: 1, project_id: API, audit_id: auditId, result: { outcome: "rejected", status: 409, reasons: ["version_mismatch"] } });
    const { items } = await w.list(human(OWNER));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ record_id: auditId, target: null, result: { outcome: "partial", status: 200, reasons: ["version_mismatch"] } });
  });

  it("プロジェクト・主体・入口・期間で絞れる", async () => {
    const w = world();
    const a = w.seed(1);
    const b = w.seed(2, { project_id: API, actor: humanActor(MEMBER) });
    const c = w.seed(3, { actor: delegationActor(MEMBER), channel: "api" });
    const d = w.seed(4, { project_id: API, actor: missionActor(MEMBER, 1), channel: "mcp" });
    const owner = human(OWNER);
    expect(await w.ids(owner, { project_id: WEB })).toEqual([c, a]);
    expect(await w.ids(owner, { actor: MEMBER, project_id: API })).toEqual([d, b]);
    expect(await w.ids(owner, { actor: MEMBER, project_id: WEB })).toEqual([c]);
    expect(await w.ids(owner, { entry: "api" })).toEqual([c]);
    // 両端を含む。秒までの時刻でも同じ
    expect(await w.ids(owner, { from: "2026-12-01T00:02:00Z", to: "2026-12-01T00:02:00Z" })).toEqual([b]);
    expect(await w.ids(owner, { from: "2026-12-01T00:03:00Z", to: "2026-12-01T00:01:00Z" })).toEqual([]);
  });

  it("古い分をカーソルで読み足せ、重なりも抜けも無い。形の違うカーソルは 400", async () => {
    const w = world();
    const all = Array.from({ length: 7 }, (_, k) => w.seed(k < 4 ? 1 : k, { project_id: k % 2 === 0 ? WEB : API })).reverse();
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Reply = await w.list(human(OWNER), { limit: 3, ...(cursor === null ? {} : { cursor }) });
      seen.push(...page.items.map((r) => r.record_id));
      cursor = page.next_cursor;
      expect(cursor ?? "").not.toContain("prj_");
    } while (cursor !== null);
    expect(seen).toEqual(all);
    expect(await w.call(human(OWNER), "audit_records.list", { team_id: TEAM, cursor: "x" })).toEqual({ ok: false, status: 400, reason: "item_invalid" });
  });

  it("1 回の問い合わせに収まらない量でも、絞り込みに当たる古い記録へ届き、読む量の上限で切れたら続きのカーソルを返す", async () => {
    const w = world();
    const old = w.seed(0, { actor: humanActor(MEMBER) });
    for (let k = 1; k <= 700; k += 1) w.seed(k);
    expect(await w.ids(human(MEMBER))).toEqual([old]);
    for (let k = 701; k <= 5_200; k += 1) w.seed(k);
    const first = await w.list(human(MEMBER));
    expect(first.items).toEqual([]);
    expect(first.next_cursor).not.toBeNull();
    expect(await w.ids(human(MEMBER), { cursor: first.next_cursor! })).toEqual([old]);
  });

  it("本人の区切りに、返さない行が 1 回に読む数より多く続いても、その前の記録へ届く（#3796）", async () => {
    const w = world();
    const old = [w.seed(0, { project_id: WEB, owner_id: OWNER }), w.seed(1)];
    for (let k = 2; k <= 1_300; k += 1) w.seed(k, { project_id: undefined });
    expect(await w.ids(human(OWNER))).toEqual(old.toReversed());
    for (let k = 1_301; k <= 5_200; k += 1) w.seed(k, { project_id: undefined });
    const first = await w.list(human(OWNER));
    expect(first.items).toEqual([]);
    expect(await w.ids(human(OWNER), { cursor: first.next_cursor! })).toEqual(old.toReversed());
  });

  it("1 回に読む数の境目が要素の行の途中に当たっても、その要求を 1 件のまま返す", async () => {
    const w = world();
    const split = w.seed(0, { actor: humanActor(MEMBER), item_index: 0 });
    for (const item_index of [1, 2, 3]) w.seed(0, { audit_id: split, actor: humanActor(MEMBER), item_index, result: { outcome: "rejected", status: 409, reasons: [`reason_${item_index}`] } });
    for (let k = 1; k <= 498; k += 1) w.seed(k);
    expect((await w.list(human(MEMBER))).items).toEqual([expect.objectContaining({ record_id: split, result: { outcome: "partial", status: 200, reasons: ["reason_3", "reason_2", "reason_1"] } })]);
  });
});

describe("見える範囲（I2）", () => {
  it("割り当ての外の主体には、無いチーム・無いプロジェクトと同じ 404 を返し、応答にもログにも件数の違いを出さない", async () => {
    const outside = async (records: number) => {
      const w = world();
      for (let k = 0; k < records; k += 1) w.seed(k);
      const replies = [
        await w.call(human(OUTSIDER), "audit_records.list", { team_id: TEAM }),
        await w.call(human(OUTSIDER), "audit_records.list", { team_id: NO_TEAM }),
        await w.call(human(OUTSIDER), "audit_records.list", { team_id: TEAM, project_id: WEB }),
        await w.call(human(OUTSIDER), "audit_records.list", { team_id: OTHER_TEAM, project_id: WEB }),
        await w.call(human(OUTSIDER), "audit_records.list", { team_id: OTHER_TEAM, project_id: NO_PROJECT }),
        // 自分の見えるプロジェクトを、見えないチームのものとして指す
        await w.call(human(OUTSIDER), "audit_records.list", { team_id: TEAM, project_id: OTHER }),
        // 1 つのプロジェクトに絞った委任は、チームの全部を読めない
        await w.call(delegation(OWNER, [WEB]), "audit_records.list", { team_id: TEAM }),
        await w.call(delegation(OWNER, [WEB]), "audit_records.list", { team_id: TEAM, project_id: API }),
      ];
      // 時刻とかかった時間のほかは同じログになる
      return { replies, lines: w.lines.map((line) => ({ ...(JSON.parse(line) as object), time: "", duration_ms: 0 })) };
    };
    const [none, many] = [await outside(0), await outside(5)];
    expect(none.replies).toEqual(none.replies.map(() => NOT_FOUND));
    expect(many).toEqual(none);
  });

  it("自分のチームの一覧に、ほかのチームのプロジェクトの記録は混ざらず、読もうとした跡も相手のプロジェクトの記録に残らない", async () => {
    const w = world();
    const mine = w.seed(1, { project_id: OTHER, actor: humanActor(OUTSIDER) });
    const theirs = w.seed(2);
    await w.call(human(OUTSIDER), "audit_records.list", { team_id: OTHER_TEAM, project_id: WEB });
    expect(await w.ids(human(OUTSIDER), { team_id: OTHER_TEAM })).toEqual([mine]);
    expect(await w.ids(human(OWNER))).toEqual([theirs]);
  });

  it("メンバーは自分と、自分の委任と、自分のミッションのセッションの AI の記録だけを読み、ほかの人で絞っても 0 件", async () => {
    const w = world();
    w.seed(1);
    const own = w.seed(2, { actor: humanActor(MEMBER) });
    const delegated = w.seed(3, { actor: delegationActor(MEMBER) });
    w.seed(4, { actor: { kind: "runner", project_id: WEB } });
    const mission = w.seed(5, { actor: missionActor(MEMBER, 1) });
    w.seed(6, { actor: missionActor(OWNER, 2) });
    expect(await w.ids(human(MEMBER))).toEqual([mission, delegated, own]);
    expect(await w.ids(human(MEMBER), { project_id: WEB })).toEqual([mission, delegated, own]);
    expect((await w.list(human(MEMBER), { actor: OWNER })).items).toEqual([]);
  });

  it("委任は、範囲のプロジェクトを指せば読める", async () => {
    const w = world();
    const record = w.seed(1);
    expect(await w.ids(delegation(OWNER, [WEB]), { project_id: WEB })).toEqual([record]);
  });
});

describe("シークレットの値を見た記録（#3500）", () => {
  const SECRET_ID = `sec_${uuid(1)}`;
  const viewed = (team: Id<"team">, over: Partial<AuditRow> = {}): Partial<AuditRow> => ({ operation: "secret_values.get", item_index: 0, target_ids: [SECRET_ID], secret_view: { name: "NPM_TOKEN", team_id: team }, ...over });
  const inTeam = (team: Id<"team">, over: Partial<AuditRow> = {}) => viewed(team, { project_id: undefined, ...over });

  it("オーナーは、プロジェクトとチームのシークレットの値をだれがいつ見たかを、名前とともに新しい順に読める", async () => {
    const w = world();
    const project = w.seed(1, viewed(TEAM));
    const other = w.seed(2);
    const team = w.seed(3, inTeam(TEAM));
    const { items } = await w.list(human(OWNER));
    expect(items.map((r) => [r.record_id, r.secret_name])).toEqual([[team, "NPM_TOKEN"], [other, undefined], [project, "NPM_TOKEN"]]);
    expect(items[0]).toMatchObject({ actor: { kind: "human", user_id: OWNER }, occurred_at: "2026-12-01T00:03:00.000Z", operation: "secret_values.get", target: SECRET_ID });
  });

  it("チームのシークレットの記録は、メンバー・委任・ミッションの AI・ほかのチームのオーナーに返さず、プロジェクトで絞った一覧にも混ぜない", async () => {
    const w = world();
    const mission: Principal = { kind: "mission", userId: OWNER, sessionId: id("ses", 1) };
    // メンバーが、オーナーだったときに見た記録
    w.seed(1, inTeam(TEAM, { actor: humanActor(MEMBER) }));
    w.seed(2, inTeam(TEAM));
    const shared = w.seed(3);
    expect(await w.ids(human(MEMBER))).toEqual([]);
    expect(await w.ids(delegation(OWNER, [WEB, API]))).toEqual([shared]);
    expect(await w.ids(mission)).toEqual([shared]);
    expect(await w.ids(human(OUTSIDER), { team_id: OTHER_TEAM })).toEqual([]);
    expect(await w.ids(human(OWNER), { project_id: WEB })).toEqual([shared]);
  });

  it("プロジェクトを移した先のチームには、前のチームが登録したシークレットの名前を返さない", async () => {
    const w = world();
    const before = w.seed(1, viewed(OTHER_TEAM));
    const after = w.seed(2, viewed(TEAM));
    const { items } = await w.list(human(OWNER));
    expect(items.map((r) => [r.record_id, "secret_name" in r])).toEqual([[after, true], [before, false]]);
  });
});

describe("秘密と個人情報（I9）", () => {
  it("行の主体に形の外の値が紛れていても、応答とログに出さない", async () => {
    const w = world();
    w.seed(1, { actor: { ...humanActor(OWNER), email: "ops@example.com", mcp_client_name: "example-secret" } });
    w.seed(2, { actor: { ...delegationActor(OWNER), token: "example-secret" } });
    w.seed(3, { actor: { ...missionActor(OWNER, 1), token: "example-secret" } });
    const reply = await w.list(human(OWNER));
    expect(reply.items).toHaveLength(3);
    expect(JSON.stringify(reply) + w.lines.join("\n")).not.toMatch(/ops@example\.com|example-secret/);
  });

  it("委任のクライアントの名前と MCP の名乗りがメールアドレスの形でも、記録の行に残さず、名前は委任の行から引いて返す", async () => {
    const w = world();
    w.seedDelegation(OWNER, "ops@example.com");
    expect(await w.call(delegation(OWNER, [WEB], "ops@example.com"), "projects.update", { project_id: WEB, name: "acme-new", version: 1 })).toMatchObject({ ok: true });
    expect(w.table.rows("audit")).toHaveLength(2);
    expect(JSON.stringify(w.table.rows("audit"))).not.toContain("ops@example.com");
    const { items } = await w.list(human(OWNER));
    expect(items[0]?.actor).toEqual({ kind: "delegation", user_id: OWNER, display_name: "name-owner", delegation_id: id("dlg", 9), client_name: "ops@example.com" });
  });

  it("委任の行が無いか読めなければ、委任のクライアントの名前の代わりに委任の ID を返す", async () => {
    const w = world();
    w.table.seed("users", { pk: `USER#${MEMBER}`, sk: `DELEGATION#${id("dlg", 9)}`, broken: true });
    w.seed(1, { actor: delegationActor(OUTSIDER) });
    w.seed(2, { actor: delegationActor(MEMBER) });
    const { items } = await w.list(human(OWNER));
    expect(items.map((r) => r.actor["client_name"])).toEqual([id("dlg", 9), id("dlg", 9)]);
  });
});
