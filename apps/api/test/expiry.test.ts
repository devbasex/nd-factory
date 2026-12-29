import { DATA_FORMS } from "@nd-factory/contracts/data-form";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { noticeCodec, type NoticeRow } from "@nd-factory/contracts/rows/notices";
import { usageDayCodec } from "@nd-factory/contracts/rows/saas";
import { invitationCodec } from "@nd-factory/contracts/rows/teams";
import { DELEGATION_KEEP_DAYS, delegationCodec, delegationExpireAt, type DelegationRow, delegationUsedCodec, userCodec } from "@nd-factory/contracts/rows/users";
import { TABLES } from "@nd-factory/contracts/tables";
import { AUDIT_RETENTION_DAYS } from "@nd-factory/core/audit";
import { createClock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { createLogger } from "@nd-factory/core/log";
import type { Context } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { fakeTable, type FakeTable } from "../../../packages/core/test/fakes/table.ts";
import { createExpiryHandler, type ExpiryEvent, isExpiryEvent } from "../src/entries/expiry.ts";
import { createMigrateHandler, MIGRATE_RESERVE_MS, startEventOf } from "../src/entries/migrate.ts";

// 期限の無い行に期限を足す移しを、偽の表の上で動かす

const NOW = Date.parse("2027-01-15T00:00:00.000Z");
// 操作の記録を 90 日にした版が届いた時刻
const SINCE = "2026-12-29T04:00:00.000Z";
const RUN_ID = "0b6e3c2a-5d4f-4a1b-9c8d-7e6f5a4b3c2d";
const uuid = (n: number) => `01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}`;
const base = { schema_version: 1, version: 3, incarnation: "3f2b6c1e-8a4d-4f7b-9c2e-1d5a7b9e0f13" } as const;
const USER = `usr_${uuid(1)}`;
const TEAM = `team_${uuid(1)}`;
const after = (at: string, days: number) => Math.floor(Date.parse(at) / 1000) + days * 86_400;

const notice = (n: number, occurredAt: string, over: Partial<NoticeRow> = {}) =>
  writeRow(noticeCodec, { ...base, notice_id: `ntc_${uuid(n)}`, user_id: USER, project_id: `prj_${uuid(1)}`, kind: "approval", target_id: `apr_${uuid(n)}`, occurred_at: occurredAt, deliveries: {}, ...over });
const delegation = (n: number, times: Pick<DelegationRow, "created_at" | "expires_at"> & Partial<DelegationRow>) =>
  writeRow(delegationCodec, { ...base, delegation_id: `dlg_${uuid(n)}`, user_id: USER, client_name: "acme-agent", scope_project_ids: [`prj_${uuid(1)}`], scope_kind: "read", secret_sha256: "0".repeat(64), ...times });
const used = (n: number, lastUsedAt: string) => writeRow(delegationUsedCodec, { ...base, delegation_id: `dlg_${uuid(n)}`, user_id: USER, last_used_at: lastUsedAt });
const invitation = (n: number, expiresAt: string, over: object = {}) =>
  writeRow(invitationCodec, { ...base, invitation_id: `inv_${uuid(n)}`, team_id: TEAM, email: "guest@example.com", role: "member", created_by: USER, created_at: "2026-12-01T00:00:00.000Z", expires_at: expiresAt, ...over });
const usageDay = (day: string, countedAt: string) => writeRow(usageDayCodec, { schema_version: 1, incarnation: base.incarnation, day, operations: [], flags: [], counted_at: countedAt });

type Raw = Record<string, unknown>;
const keyOf = (row: Raw) => ({ pk: String(row["pk"]), sk: String(row["sk"]) });

function runner(table: FakeTable, opts: { db?: Db; remaining?: () => number; stableReads?: number } = {}) {
  const lines: string[] = [];
  const log = createLogger({ request_id: "migrate", fn: "migrate", endpoint: "migrate" }, (line) => lines.push(line));
  const context = { getRemainingTimeInMillis: opts.remaining ?? (() => 60_000) } as Context;
  const deps = { db: opts.db ?? table.db, clock: createClock(() => NOW), log, tables: TABLES, stableReads: opts.stableReads ?? Number.POSITIVE_INFINITY };
  const pending: ExpiryEvent[] = [];
  const handler = createExpiryHandler({ ...deps, reinvoke: async (event) => void pending.push(event) });
  const records = (): Raw[] => lines.map((line) => JSON.parse(line) as Raw);
  return {
    deps,
    context,
    lines,
    records,
    // 続きの起動も、終わるまで流す。最後の expiry_done を返す
    run: async (event: Partial<ExpiryEvent> & Pick<ExpiryEvent, "purpose">) => {
      pending.push({ expiry_id: RUN_ID, ...event });
      for (let next = pending.shift(); next !== undefined; next = pending.shift()) await handler(next, context);
      return records().filter((r) => r["msg"] === "expiry_done").at(-1);
    },
  };
}

const expiryOf = (table: FakeTable, name: "users" | "teams" | "notices" | "saas", row: Raw) => table.row(name, keyOf(row))?.["expire_at"];

describe("足す期限", () => {
  it("通知は届いてから、招待は期限から、使われ方の日ごとの行は数えてから 90 日。ほかの行には足さない", async () => {
    const table = fakeTable();
    const n = notice(1, "2027-01-10T01:02:03.456Z");
    const invitations = [invitation(1, "2026-12-08T00:00:00.000Z"), invitation(2, "2026-12-09T00:00:00.000Z", { accepted_by: USER, accepted_at: "2026-12-02T00:00:00.000Z" })];
    const day = usageDay("2027-01-13", "2027-01-14T00:30:00.000Z");
    const user = writeRow(userCodec, { ...base, user_id: USER, display_name: "acme", login_count: 1, created_at: SINCE });
    table.seed("notices", n);
    for (const row of invitations) table.seed("teams", row);
    table.seed("saas", day);
    table.seed("users", user);
    const r = runner(table);
    for (const purpose of ["notices", "teams", "saas"] as const) await r.run({ purpose, apply: true });
    await r.run({ purpose: "users", apply: true, short_records_since: SINCE });
    expect(expiryOf(table, "notices", n)).toBe(after("2027-01-10T01:02:03.456Z", 90));
    expect(invitations.map((row) => expiryOf(table, "teams", row))).toEqual([after("2026-12-08T00:00:00.000Z", 90), after("2026-12-09T00:00:00.000Z", 90)]);
    expect(expiryOf(table, "saas", day)).toBe(after("2027-01-14T00:30:00.000Z", 90));
    expect(table.row("users", keyOf(user))).toEqual(user);
  });

  it("委任は、記録を 90 日にした版が届く前に作ったものは 1 年、届いた後のものは 90 日を、期限か取り消しの早い方から残す。使った時刻の行も同じ", async () => {
    const [EXPIRES, REVOKED] = ["2027-03-01T00:00:00.000Z", "2027-01-05T00:00:00.000Z"];
    const before = { created_at: "2026-12-29T03:59:59.999Z", expires_at: EXPIRES };
    const cases: [Raw, number][] = [
      [delegation(1, before), after(EXPIRES, 365)],
      [delegation(2, { ...before, revoked_at: REVOKED }), after(REVOKED, 365)],
      [delegation(3, { created_at: SINCE, expires_at: EXPIRES }), after(EXPIRES, 90)],
      [delegation(4, { created_at: SINCE, expires_at: EXPIRES, revoked_at: REVOKED }), after(REVOKED, 90)],
      // 期限の後に取り消した
      [delegation(5, { created_at: SINCE, expires_at: REVOKED, revoked_at: "2027-01-06T00:00:00.000Z" }), after(REVOKED, 90)],
    ];
    const table = fakeTable();
    cases.forEach(([row], i) => {
      table.seed("users", row);
      table.seed("users", used(i + 1, "2027-01-04T00:00:00.000Z"));
    });
    await runner(table).run({ purpose: "users", apply: true, short_records_since: SINCE });
    expect(cases.map(([row]) => expiryOf(table, "users", row))).toEqual(cases.map(([, expiry]) => expiry));
    expect(cases.map((_, i) => expiryOf(table, "users", used(i + 1, SINCE)))).toEqual(cases.map(([, expiry]) => expiry));
  });

  it("新しく作る委任の残す長さは、操作の記録と同じ", () => {
    expect(DELEGATION_KEEP_DAYS).toBe(AUDIT_RETENTION_DAYS);
    expect(delegationExpireAt({ expires_at: SINCE }, DELEGATION_KEEP_DAYS)).toBe(after(SINCE, 90));
  });
});

describe("何度流しても同じ", () => {
  it("期限のほかの列を変えず、2 回目は 1 行も書かない。途中で止まっても続きから全部の行を見る", async () => {
    const table = fakeTable();
    const rows = [1, 2, 3, 4].map((n) => notice(n, `2027-01-0${n}T00:00:00.000Z`, { read_at: SINCE }));
    // 旧い書き手の行（世代の列が無い）と、もう期限のある行
    delete (rows[0] as Raw)["incarnation"];
    (rows[3] as Raw)["expire_at"] = 1_900_000_000;
    for (const row of rows) table.seed("notices", row);
    // 1 行ごとに残り時間が尽きる
    let checks = 0;
    const r = runner(table, { remaining: () => ((checks += 1) % 2 === 0 ? MIGRATE_RESERVE_MS : 60_000) });
    expect(await r.run({ purpose: "notices", apply: true })).toMatchObject({ level: "info", apply: true, counts: { notice: { missing: 3, written: 3 } } });
    expect(r.records().filter((x) => x["msg"] === "expiry_continued").length).toBeGreaterThan(0);
    const once = rows.map((row) => table.row("notices", keyOf(row)));
    expect(once).toEqual(rows.map((row, i) => ({ ...row, expire_at: i === 3 ? 1_900_000_000 : after(`2027-01-0${i + 1}T00:00:00.000Z`, 90) })));
    const writes = table.transactions.length;
    expect(await runner(table).run({ purpose: "notices", apply: true })).toMatchObject({ counts: {} });
    expect(rows.map((row) => table.row("notices", keyOf(row)))).toEqual(once);
    expect(table.transactions).toHaveLength(writes);
  });

  it("移しの間に利用者が変えた行は、変えた後の中身に期限を足す", async () => {
    const table = fakeTable();
    const row = notice(1, "2027-01-10T00:00:00.000Z");
    table.seed("notices", row);
    let raced = false;
    const db: Db = {
      ...table.db,
      async transactWrite(items) {
        if (!raced) table.seed("notices", { ...row, version: 4, read_at: SINCE });
        raced = true;
        return table.db.transactWrite(items);
      },
    };
    await runner(table, { db }).run({ purpose: "notices", apply: true });
    expect(table.row("notices", keyOf(row))).toEqual({ ...row, version: 4, read_at: SINCE, expire_at: after("2027-01-10T00:00:00.000Z", 90) });
  });

  it("読めない行は書かずに数え、error で終わる。記録に行の値を出さない", async () => {
    const table = fakeTable();
    const broken = { ...notice(1, "2027-01-10T00:00:00.000Z"), kind: "unknown" };
    table.seed("notices", broken);
    const r = runner(table);
    expect(await r.run({ purpose: "notices", apply: true })).toMatchObject({ level: "error", refusedByReason: { shape_invalid: 1 } });
    expect(table.row("notices", keyOf(broken))).toEqual(broken);
    expect(r.lines.join("\n")).not.toContain(USER);
  });
});

describe("書かずに数える", () => {
  it("期限の無い行と、足すと過去になる行の数を返し、書かない。apply を渡さなければこちらになる", async () => {
    const table = fakeTable();
    // ちょうど 90 日前・その 1 秒後・ずっと前
    for (const [n, at] of [[1, "2026-10-17T00:00:00.000Z"], [2, "2026-10-17T00:00:01.000Z"], [3, "2026-01-01T00:00:00.000Z"]] as const) table.seed("notices", notice(n, at));
    const before = table.rows("notices");
    const r = runner(table);
    expect(await r.run({ purpose: "notices" })).toMatchObject({ apply: false, counts: { notice: { missing: 3, past: 2 } } });
    expect(table.rows("notices")).toEqual(before);
    expect(table.transactions).toEqual([]);
  });
});

describe("今の stable が読める形", () => {
  it("stable が読めない形なら、書く起動は 1 行も書かずに理由を残して終わり、数えるだけの起動は動く", async () => {
    const table = fakeTable();
    const row = notice(1, "2027-01-10T01:02:03.456Z");
    table.seed("notices", row);
    const r = runner(table, { stableReads: DATA_FORMS.writes - 1 });
    expect(await r.run({ purpose: "notices", apply: true })).toBeUndefined();
    expect(table.row("notices", keyOf(row))).toEqual(row);
    expect(r.records()).toHaveLength(1);
    expect(r.records()[0]).toMatchObject({ level: "warn", msg: "expiry_waits_for_stable", expiry_id: RUN_ID, purpose: "notices" });
    expect(await r.run({ purpose: "notices" })).toMatchObject({ level: "info", apply: false });
  });
});

describe("自動では始まらない", () => {
  it("スケジュールの起動（表の用途 saas）は、期限を足す移しにならず、日ごとの行に期限を足さない", async () => {
    const scheduled = { scheduled: "saas" } as const;
    expect(isExpiryEvent(scheduled)).toBe(false);
    expect(isExpiryEvent(null)).toBe(false);
    const table = fakeTable();
    const day = usageDay("2026-01-01", "2026-01-02T00:30:00.000Z");
    table.seed("saas", day);
    const r = runner(table);
    await createMigrateHandler({ ...r.deps, reinvoke: async () => {} })(startEventOf(scheduled, () => RUN_ID), r.context);
    expect(r.records().some((x) => x["msg"] === "migrate_done")).toBe(true);
    expect(table.row("saas", keyOf(day))).toEqual(day);
  });

  it.each([
    ["起動の ID が無い", { expiry_id: "", purpose: "notices" }, "expiry_id"],
    ["期限を足す行の無い表", { purpose: "audit" }, "purpose"],
    ["users で、記録を 90 日にした時刻が無い", { purpose: "users" }, "short_records_since"],
    ["users で、時刻の形が違う", { purpose: "users", short_records_since: "2026-12-29" }, "short_records_since"],
  ] as const)("%s起動は、表を読まずに断る", async (_name, event, reason) => {
    const table = fakeTable();
    table.seed("users", delegation(1, { created_at: SINCE, expires_at: SINCE }));
    const r = runner(table);
    expect(await r.run({ apply: true, ...event })).toBeUndefined();
    expect(r.records()).toEqual([expect.objectContaining({ level: "error", msg: "expiry_invalid_event", reason })]);
    expect(table.transactions).toEqual([]);
  });
});
