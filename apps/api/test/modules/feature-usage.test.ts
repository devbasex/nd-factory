import { FEATURE_FLAG_NAMES } from "@nd-factory/contracts/feature-flags";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { auditCodec, type AuditRow } from "@nd-factory/contracts/rows/audit";
import type { ProjectRow } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec, saasOwnerCodec, usageDayCodec, type UsageCount, type UsageDayRow } from "@nd-factory/contracts/rows/saas";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { AuthSetup, Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { dispatch } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { fakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { BY_FLAG, countFeatureUsage, JUDGED_DAYS, judgeUsage, LOW_BELOW } from "../../src/modules/saas/feature-usage.ts";
import { createSaasHandlers, featureFlagsOf } from "../../src/modules/saas/index.ts";
import * as machineSide from "./machine-harness.ts";

// 機能の使われ方（docs/nd-factory/feature-usage.md）。集計の関数と読み取りの操作を、偽の表の上でつなぐ

const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const NOW = "2026-12-20T01:00:00.000Z";
const [TODAY, DAY, BEFORE] = ["2026-12-20", "2026-12-19", "2026-12-18"];
const id = (kind: string, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}`;
const [A, B] = [id("usr", 1), id("usr", 2)] as [Id<"usr">, Id<"usr">];
const PROJECT = id("prj", 1) as Id<"prj">;
const human = (userId: Id<"usr">): Principal => ({ kind: "human", userId, cognitoSub: `sub-${userId}`, sessionId: "jti", boundAuthTime: NOW, authTime: 1 });

type Used = Partial<Pick<AuditRow, "project_id" | "item_index" | "result" | "feature" | "count">> & { readonly at?: string; readonly actor?: AuditRow["actor"] };

function world() {
  const table = fakeTable();
  const queried: string[] = [];
  const scanned: string[] = [];
  const db: Db = {
    ...table.db,
    query: async (name, key, opts) => {
      if (name === "audit") queried.push(`${key.partition.value} ${key.sort?.op === "begins_with" ? key.sort.value : "?"}`);
      return table.db.query(name, key, opts);
    },
    scan: async (name, opts) => {
      scanned.push(name);
      return table.db.scan(name, opts);
    },
  };
  const clock = createClock(() => Date.parse(NOW));
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => undefined);
  for (const userId of [A, B]) table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: userId, login_count: 1, display_name: "acme-name", created_at: NOW }));
  const saasOwner = (userId: Id<"usr">) => table.seed("saas", writeRow(saasOwnerCodec, { schema_version: 1, incarnation: INC, user_id: userId, added_at: NOW }));
  let n = 0;
  const used = (userId: Id<"usr">, operation: string, more: Used = {}) => {
    n += 1;
    const row = { schema_version: 1, audit_id: id("aud", n), request_id: "r", at: `${DAY}T03:00:00.000Z`, actor: { kind: operation.startsWith("machine.") ? "machine" : "human", user_id: userId }, channel: "screen", operation, target_ids: [], result: { outcome: "ok", status: 200, reasons: [] }, expire_at: 1_900_000_000, ...more } as AuditRow;
    table.seed("audit", writeRow(auditCodec, row));
  };
  const count = () => countFeatureUsage({ db, clock, log });
  const dayRow = (day: string) => table.rows("saas").find((r) => r["sk"] === `DAY#${day}`) as UsageDayRow | undefined;
  const seedDay = (row: Pick<UsageDayRow, "day" | "operations" | "flags">) => table.seed("saas", writeRow(usageDayCodec, { schema_version: 1, incarnation: INC, counted_at: NOW, ...row }));
  const read = async (principal: Principal) => {
    const handlers = createSaasHandlers(featureFlagsOf(db, clock, log), async () => []);
    const out = await dispatch({ endpoint: "user", channel: "screen", operation: "saas_feature_usage.get", token: null, principal, items: [{}], requestId: "req-1", remainingMs: () => 10_000 }, { operations: OPERATIONS, handlers, scope: createApiScope(db), auth: {} as AuthSetup, db, clock, log });
    return (out.kind === "items" ? out.items[0] : out) as { ok: boolean; reason?: string; item?: { counted_days: string[]; features: { name: string; kind: string; status: string; uses: number; days: unknown[] }[] } };
  };
  return { table, db, queried, scanned, saasOwner, used, count, dayRow, seedDay, read };
}

// 使われ方に出さない操作: 読む操作と、手元の Chrome の状態の報告
const isExcluded = (name: string): boolean => name === "local_browsers.report" || OPERATIONS.some((op) => op.name === name && op.access === "read");
const of = (counts: readonly UsageCount[] | undefined, name: string) => counts?.find((c) => c.name === name);
const project = { schema_version: 1, version: 1, incarnation: INC, project_id: PROJECT } as unknown as ProjectRow;

describe("日ごとの集計", () => {
  it("操作ごとに、使われた回数と使った人の数を数え、使われなかった操作は 0 で残す", async () => {
    const w = world();
    w.used(A, "local_inputs.create");
    w.used(A, "local_inputs.create");
    w.used(B, "local_inputs.create");
    await w.count();
    expect(of(w.dayRow(DAY!)?.operations, "local_inputs.create")).toEqual({ name: "local_inputs.create", uses: 3, people: 2 });
    expect(of(w.dayRow(DAY!)?.operations, "consultations.create")).toEqual({ name: "consultations.create", uses: 0, people: 0 });
  });

  it("日ごとの行は、数えてから 90 日で消える期限を持つ", async () => {
    const w = world();
    await w.count();
    const row = w.dayRow(DAY!);
    expect(row?.expire_at).toBe(Math.floor(Date.parse(String(row?.counted_at)) / 1000) + 90 * 86_400);
  });

  it("プロジェクトの区切りにある記録も、同じ人として数える", async () => {
    const w = world();
    w.table.seed("projects", { ...project, pk: `PROJECT#${PROJECT}`, sk: "PROJECT" });
    w.used(A, "approvals.answer");
    w.used(A, "approvals.answer", { project_id: PROJECT });
    await w.count();
    expect(of(w.dayRow(DAY!)?.operations, "approvals.answer")).toMatchObject({ uses: 2, people: 1 });
  });

  it("要素の行・断った要求・サーバーがマシンの要求の中で書いた行・終わっていない日の行は数えない", async () => {
    const w = world();
    w.used(A, "local_inputs.create", { item_index: 0 });
    w.used(A, "local_inputs.create", { result: { outcome: "rejected", status: 403, reasons: [] } });
    w.used(A, "local_inputs.create", { actor: { kind: "machine", user_id: A } });
    w.used(A, "local_inputs.create", { at: `${TODAY}T00:00:00.000Z` });
    await w.count();
    expect(of(w.dayRow(DAY!)?.operations, "local_inputs.create")).toMatchObject({ uses: 0, people: 0 });
    expect(w.dayRow(TODAY!)).toBeUndefined();
  });

  it("件数にまとめた行があっても、ほかの記録の集計は変わらない（#3342）", async () => {
    const w = world();
    w.used(A, "local_inputs.create");
    w.used(A, "approvals.list", { count: 60 });
    w.used(A, "local_browsers.report", { count: 60 });
    w.used(A, "local_inputs.create", { count: 60, result: { outcome: "rejected", status: 403, reasons: ["role_insufficient"] } });
    await w.count();
    expect(w.dayRow(DAY!)?.operations.filter((c) => c.uses > 0)).toEqual([{ name: "local_inputs.create", uses: 1, people: 1 }]);
  });

  it("トグルは対応する操作の合計で数え、同じ人が 2 つの操作を使っても 1 人にする。断った理由のある行は数えない。Off のトグルは行に置かない", async () => {
    const w = world();
    w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "session_move", on: false, updated_at: NOW }));
    w.used(A, "local_browsers.create");
    w.used(A, "machine.browser_connections.create");
    w.used(A, "machine.browser_connections.create", { result: { outcome: "ok", status: 200, reasons: ["feature_disabled"] } });
    await w.count();
    const flags = w.dayRow(DAY!)?.flags;
    expect(of(flags, "local_browser")).toEqual({ name: "local_browser", uses: 2, people: 1 });
    expect(of(flags, "session_move")).toBeUndefined();
  });

  it("専用の操作を持つトグルは、ほかの操作の記録に残した機能の名前も足し、同じ人は 1 人にする（#3913）", async () => {
    const w = world();
    w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "secret_shares", on: true, updated_at: NOW }));
    w.used(A, "secret_shares.create");
    w.used(A, "setting_plans.apply");
    w.used(A, "setting_plans.apply", { item_index: 0, feature: "secret_shares" });
    w.used(B, "setting_plans.apply", { item_index: 0, feature: "secret_shares" });
    await w.count();
    expect(of(w.dayRow(DAY!)?.flags, "secret_shares")).toEqual({ name: "secret_shares", uses: 3, people: 2 });
  });

  it("専用の操作を持たないトグルは、成功した記録に残した機能の名前で数え、要約の行と二重に数えない。使われなければ 0 で残す", async () => {
    const w = world();
    for (const feature of ["element_pick", "onboarding", "mission_scenarios"]) {
      w.used(A, "local_inputs.create");
      w.used(A, "local_inputs.create", { item_index: 0, feature });
    }
    w.used(B, "local_inputs.create", { item_index: 0, feature: "element_pick" });
    w.used(B, "local_inputs.create", { item_index: 0, feature: "element_pick", result: { outcome: "rejected", status: 409, reasons: ["question_closed"] } });
    w.used(A, "notices.mark_read", { item_index: 0, feature: "notice.web_push" });
    w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "connectors.notion", on: true, updated_at: NOW }));
    w.used(A, "", { feature: "connectors.notion" });
    await w.count();
    const row = w.dayRow(DAY!);
    expect(of(row?.flags, "element_pick")).toMatchObject({ uses: 2, people: 2 });
    for (const name of ["onboarding", "mission_scenarios", "notice.web_push", "connectors.notion"]) expect(of(row?.flags, name)).toMatchObject({ uses: 1, people: 1 });
    expect(of(row?.flags, "notice.slack")).toMatchObject({ uses: 0, people: 0 });
    expect(of(row?.operations, "local_inputs.create")).toMatchObject({ uses: 3, people: 1 });
  });

  it("行に、利用者とプロジェクトの ID・呼び名を残さない", async () => {
    const w = world();
    w.table.seed("projects", { ...project, pk: `PROJECT#${PROJECT}`, sk: "PROJECT" });
    w.used(A, "approvals.answer", { project_id: PROJECT });
    await w.count();
    const text = JSON.stringify(w.dayRow(DAY!));
    for (const secret of [A, PROJECT, "acme-name"]) expect(text).not.toContain(secret);
  });

  it("理解の記録の操作は、答えた回数を件数でも見せないよう、行に置かない", async () => {
    const w = world();
    w.used(A, "understandings.advance");
    await w.count();
    expect(w.dayRow(DAY)?.operations.filter(({ name }) => name.startsWith("understandings."))).toEqual([]);
  });

  it("読む操作と手元の Chrome の状態の報告は行に置かず、変える操作とトグルは同じ記録から今までどおり数える", async () => {
    const w = world();
    for (const operation of ["users.get", "local_browsers.list", "documents.search", "local_browsers.report"]) w.used(A, operation);
    for (const operation of ["local_inputs.create", "local_browsers.create", "teams.delete", "machine.mission_tokens.create"]) w.used(A, operation);
    // 要約の行と、機能の名前を残した要素の行
    w.used(B, "local_inputs.create");
    w.used(B, "local_inputs.create", { item_index: 0, feature: "element_pick" });
    await w.count();
    const row = w.dayRow(DAY!);
    expect(row?.operations.map(({ name }) => name).filter(isExcluded)).toEqual([]);
    expect(row?.operations.filter(({ uses }) => uses > 0).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "local_browsers.create", uses: 1, people: 1 },
      { name: "local_inputs.create", uses: 2, people: 2 },
      { name: "teams.delete", uses: 1, people: 1 },
    ]);
    expect(row?.flags.filter(({ uses }) => uses > 0).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "element_pick", uses: 1, people: 1 },
      { name: "local_browser", uses: 1, people: 1 },
      { name: "mission_token", uses: 1, people: 1 },
    ]);
  });

  it("トグルの判定に使う操作は、定期の通信の印を持たない", () => {
    const counted = OPERATIONS.filter((op) => BY_FLAG.has(op.name));
    expect(counted).toHaveLength(BY_FLAG.size);
    expect(counted.filter((op) => op.periodic).map((op) => op.name)).toEqual([]);
  });

  it("操作の記録は走査せず、日で絞って引く。数え終えた日は読み直さず、抜けた日だけを数える", async () => {
    const w = world();
    w.seedDay({ day: BEFORE!, operations: [], flags: [] });
    await w.count();
    expect(w.scanned).not.toContain("audit");
    expect(w.queried.sort()).toEqual([DAY, "2026-12-17"].flatMap((day) => [A, B].map((user) => `USER#${user} ${day}T`)).sort());
    w.queried.length = 0;
    await w.count();
    expect(w.queried).toEqual([]);
  });
});

describe("使われ方の少ない機能の判定", () => {
  const days = (n: number, uses: number): UsageCount[] => Array.from({ length: n }, () => ({ name: "x", uses, people: uses === 0 ? 0 : 1 }));

  it("14 日そろい、合計が境目より少なければ low、境目なら used", () => {
    const rest = days(JUDGED_DAYS - 1, 0);
    expect(judgeUsage([{ name: "x", uses: LOW_BELOW - 1, people: 1 }, ...rest], true)).toEqual({ status: "low", uses: LOW_BELOW - 1 });
    expect(judgeUsage([{ name: "x", uses: LOW_BELOW, people: 1 }, ...rest], true)).toEqual({ status: "used", uses: LOW_BELOW });
  });

  it("出してから 14 日たっていなければ、使われていなくても low にしない", () => {
    expect(judgeUsage(days(JUDGED_DAYS - 1, 0), true).status).toBe("recent");
    expect(judgeUsage([...days(JUDGED_DAYS - 1, 0), undefined, ...days(3, 0)], true).status).toBe("recent");
  });

  it("14 日より前の使われ方は足さない", () => {
    expect(judgeUsage([...days(JUDGED_DAYS, 0), ...days(5, 100)], true)).toEqual({ status: "low", uses: 0 });
  });

  it("めったに使わない操作は判定しない", () => {
    expect(judgeUsage(days(JUDGED_DAYS, 0), false).status).toBe("not_judged");
  });
});

describe("saas_feature_usage.get", () => {
  const seeded = () => {
    const w = world();
    w.saasOwner(A);
    const zero = (name: string) => ({ name, uses: 0, people: 0 });
    for (let d = 1; d <= JUDGED_DAYS; d += 1) {
      const day = `2026-12-${String(d).padStart(2, "0")}`;
      w.seedDay({ day, operations: [{ name: "local_inputs.create", uses: 5, people: 2 }, zero("consultations.create"), zero("teams.delete"), zero("saas_developer_modes.update")], flags: [d === 3 ? { name: "local_browser", uses: 2, people: 1 } : zero("local_browser")] });
    }
    return w;
  };

  it("SaaS オーナーは、操作とトグルごとの日ごとの数と、使われ方の少ない機能を読める", async () => {
    const { item } = await seeded().read(human(A));
    const feature = (name: string) => item?.features.find((f) => f.name === name);
    expect(item?.counted_days).toHaveLength(JUDGED_DAYS);
    expect(item?.counted_days[0]).toBe("2026-12-14");
    expect(feature("local_browser")).toEqual({ kind: "flag", name: "local_browser", status: "low", uses: 2, days: [{ day: "2026-12-03", uses: 2, people: 1 }] });
    expect(feature("consultations.create")?.status).toBe("low");
    expect(feature("local_inputs.create")).toMatchObject({ kind: "operation", status: "used", uses: 70 });
    expect([feature("teams.delete")?.status, feature("saas_developer_modes.update")?.status]).toEqual(["not_judged", "not_judged"]);
    expect(feature("element_pick")).toEqual({ kind: "flag", name: "element_pick", status: "recent", uses: 0, days: [] });
    // 端末の中だけで済む機能は数えられないので、使われていないとみなさない
    expect(feature("message_history")).toEqual({ kind: "flag", name: "message_history", status: "not_judged", uses: 0, days: [] });
    expect(item?.features.filter((f) => f.kind === "flag").map((f) => f.name)).toEqual([...FEATURE_FLAG_NAMES]);
  });

  it("前の版が数えた日の行に残る、読む操作と手元の Chrome の状態の報告は出さず、同じ行の変える操作とトグルの数は出す", async () => {
    const w = world();
    w.saasOwner(A);
    const count = (name: string, uses: number) => ({ name, uses, people: 1 });
    w.seedDay({ day: DAY!, operations: [count("users.get", 1200), count("local_browsers.report", 300), count("local_inputs.create", 5), count("teams.delete", 1)], flags: [count("local_browser", 2)] });
    const features = (await w.read(human(A))).item?.features ?? [];
    expect(features.map(({ name }) => name).filter(isExcluded)).toEqual([]);
    expect(features.filter(({ uses }) => uses > 0).map(({ kind, name, status, uses, days }) => ({ kind, name, status, uses, days }))).toEqual(
      expect.arrayContaining([
        { kind: "flag", name: "local_browser", status: "recent", uses: 2, days: [{ day: DAY, uses: 2, people: 1 }] },
        { kind: "operation", name: "local_inputs.create", status: "recent", uses: 5, days: [{ day: DAY, uses: 5, people: 1 }] },
        { kind: "operation", name: "teams.delete", status: "not_judged", uses: 1, days: [{ day: DAY, uses: 1, people: 1 }] },
      ]),
    );
  });

  it("SaaS オーナーの委任も読め、SaaS オーナーでない人には 404 not_found を返す", async () => {
    const w = seeded();
    const delegation: Principal = { kind: "delegation", userId: A, delegationId: id("dlg", 9) as Id<"dlg">, scope: { projectIds: [PROJECT], operations: "read" }, clientName: "acme-agent" };
    expect((await w.read(delegation)).ok).toBe(true);
    expect(await w.read(human(B))).toMatchObject({ ok: false, status: 404, reason: "not_found" });
  });

  it("まだ 1 日も数えていなければ、0 回とせずに空で返す", async () => {
    const w = world();
    w.saasOwner(A);
    expect((await w.read(human(A))).item).toMatchObject({ counted_days: [], features: [] });
  });
});

describe("エンドポイント machine の読み取り（machine.feature_usage.get）", () => {
  const PATH = "/v1/machine/feature_usage/get";
  const asked = async (owner: boolean) => {
    const e = await machineSide.newEnv();
    if (owner) e.table.seed("saas", writeRow(saasOwnerCodec, { schema_version: 1, incarnation: INC, user_id: machineSide.OWNER, added_at: NOW }));
    e.table.seed("saas", writeRow(usageDayCodec, { schema_version: 1, incarnation: INC, counted_at: NOW, day: DAY, operations: [{ name: "local_inputs.create", uses: 3, people: 2 }, { name: "users.get", uses: 1200, people: 2 }, { name: "local_browsers.report", uses: 300, people: 2 }], flags: [] }));
    const { token, nonce } = await machineSide.register(e);
    const response = await machineSide.send(e, { path: PATH, token, nonce, body: {} });
    return { status: response.statusCode, body: machineSide.bodyOf(response) };
  };

  it("SaaS オーナーの PC には、日ごとの回数と人の数と判定を返す", async () => {
    const { status, body } = await asked(true);
    expect([status, body["counted_days"]]).toEqual([200, [DAY]]);
    expect(body["features"]).toContainEqual({ kind: "operation", name: "local_inputs.create", status: "recent", uses: 3, days: [{ day: DAY, uses: 3, people: 2 }] });
    // nd-feature-usage は、この応答をそのまま並べる
    expect((body["features"] as { name: string }[]).map(({ name }) => name).filter(isExcluded)).toEqual([]);
  });

  it("ほかの人の PC には、在ることも伝えない", async () => {
    const { status, body } = await asked(false);
    expect([status, body["reason"], body["features"]]).toEqual([404, "not_found", undefined]);
  });
});
