import { connectionCodec, machineCodec, machineCountCodec, machineKey, purgeMarkCodec, sessionCarryCodec, sessionCarryExpireAt, userPurgeMarkCodec, type MachineRow } from "@nd-factory/contracts/rows/local";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { DIAGNOSIS_LOG_FIELDS as F } from "@nd-factory/contracts/server-diagnosis";
import { createClock } from "@nd-factory/core/clock";
import { cond, putIfAbsent, writeAtomically, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { frontWatchWrite } from "@nd-factory/core/front-watch";
import { createLogger } from "@nd-factory/core/log";
import type { Context } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { fakeTable, type FakeTable } from "../../../packages/core/test/fakes/table.ts";
import { purgeExpiredCarries, removeMachineCarries } from "../src/modules/local/session-carries.ts";
import { createScheduledHandler, purgeDeletedUsers, purgeMachine, purgeRetiredMachines, purgeUser, type ScheduledDeps } from "../src/entries/scheduled-fn.ts";
import { buildRetire } from "../src/modules/machines/index.ts";
import { splitStored } from "./modules/machine-split.ts";

// 定期ジョブ（登録を解除したマシンと、消した利用者の分の削除）。設計は docs/nd-factory/detail/machines.md

const NOW = Date.parse("2026-11-24T01:02:03.000Z");
const DAY_MS = 86_400_000;
const USER = "usr_01935b4e-7c2a-7d10-8f3e-0000000000a1";
const OTHER_USER = "usr_01935b4e-7c2a-7d10-8f3e-0000000000a2";
const M1 = "mch_01935b4e-7c2a-7d10-8f3e-0000000000b1";
const M2 = "mch_01935b4e-7c2a-7d10-8f3e-0000000000b2";
const M3 = "mch_01935b4e-7c2a-7d10-8f3e-0000000000b3";
const INCARNATION = "11111111-2222-4333-8444-55555555555a";
const iso = (ms: number): string => new Date(ms).toISOString();

type Mch = `mch_${string}`;
type Usr = `usr_${string}`;

function machineRowOf(userId: string, machineId: string, state: MachineRow["state"] = "online"): MachineRow {
  return {
    schema_version: 1,
    version: 1,
    incarnation: INCARNATION,
    user_id: userId,
    machine_id: machineId,
    name: "secret-machine-name",
    fingerprint: "secret-fingerprint",
    token_sha256: { current: "a".repeat(64), retired: [] },
    recent_jtis: [],
    state,
    created_at: iso(NOW - 10 * DAY_MS),
  } as MachineRow;
}

// 設計の buildRetire（手元のマシンのモジュール）と同じ形の書き込み。状態を「登録解除」にし、削除待ちのフラグを作り、接続の行を消し、マシンの数を 1 引く。
// 版の食い違い（conflictFor のマシン）は、読んだ版と違う版を条件に入れて起こす
function fakeBuildRetire(conflictFor: readonly string[] = []): ScheduledDeps["buildRetire"] {
  return (row, kind, nowMs): readonly TransactItem[] => {
    const expected = conflictFor.includes(row.machine_id) ? row.version + 100 : row.version;
    const retired: MachineRow = { ...row, state: "deleted", removal_kind: kind, deleted_at: iso(nowMs), version: row.version + 1 };
    const mark = writeRow(purgeMarkCodec, { schema_version: 1, incarnation: INCARNATION, machine_id: row.machine_id, user_id: row.user_id, deleted_at: iso(nowMs), purge_pending: "1" });
    return [
      { table: "local", op: "put", key: machineKey(row), item: writeRow(machineCodec, retired) as never, condition: cond.eq("version", expected), onConflict: "version_mismatch" },
      putIfAbsent({ table: "local", item: mark as never, onConflict: "return_existing" }),
      { table: "local", op: "delete", key: { pk: `USER#${row.user_id}`, sk: `CONNECTION#${row.machine_id}` }, condition: cond.or(cond.exists("pk"), cond.notExists("pk")), onConflict: "fail" },
    ];
  };
}

// スパースインデックス purge-pending は、本体のフラグの行から射影の列（machine_id・user_id）だけで作る（deleted_at・requested_at は載らない）
function withIndex(table: FakeTable): Db {
  return {
    ...table.db,
    async queryIndex(tbl, index, keyCond, opts) {
      const projected = table
        .rows(tbl)
        .filter((row) => row["purge_pending"] !== undefined)
        .map((row) => ({ pk: row["pk"], sk: row["sk"], purge_pending: row["purge_pending"], machine_id: row["machine_id"], user_id: row["user_id"] }));
      table.setIndex(tbl, index, projected);
      return table.db.queryIndex(tbl, index, keyCond, opts);
    },
  };
}

// n 回目（1 から）の書き込みだけを断る。from を渡すと、その回から先をすべて断る
function failingWrites(db: Db, spec: { nth: number; from?: boolean }): Db {
  let count = 0;
  return {
    ...db,
    async transactWrite(items) {
      count += 1;
      if (spec.from === true ? count >= spec.nth : count === spec.nth) throw Object.assign(new Error("Service unavailable"), { name: "InternalServerError" });
      return db.transactWrite(items);
    },
  };
}

type Harness = {
  readonly table: FakeTable;
  readonly deps: ScheduledDeps;
  readonly closed: string[];
  readonly lines: string[];
  readonly records: () => Record<string, unknown>[];
};

function harness(extra: Partial<ScheduledDeps> = {}, nowMs: number = NOW): Harness {
  const table = fakeTable();
  const lines: string[] = [];
  const closed: string[] = [];
  const log = createLogger({ request_id: "scheduled", fn: "scheduled-fn", endpoint: "scheduled" }, (line) => lines.push(line));
  const deps: ScheduledDeps = {
    db: withIndex(table),
    clock: createClock(() => nowMs),
    log,
    remainingMs: () => 60_000,
    buildRetire: fakeBuildRetire(),
    closeApprovals: async () => {},
    closeEditors: async () => {},
    removeCarries: async () => {},
    purgeLeftConsultations: async () => {},
    purgeExpiredCarries: async () => {},
    noticeSilentMachines: async () => {},
    noticeSilentFronts: async () => {},
    settleTransfers: async () => {},
    purgeMovedSecrets: async () => {},
    closeConnection: async (connectionId) => {
      closed.push(connectionId);
    },
    ...extra,
  };
  return { table, deps, closed, lines, records: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

// マシンの会話の行（手元の会話・チャンク・末尾・状態）。purgeMachine は形を読まず、鍵だけで消す
function seedConversation(table: FakeTable, machineId: string, chunks: number): number {
  const rows: { pk: string; sk: string; schema_version: number }[] = [
    { pk: `MACHINE#${machineId}`, sk: "SESSION#host#w1", schema_version: 1 },
    { pk: `MACHINE#${machineId}`, sk: "TAIL#host#w1#0123456789abcdef-1", schema_version: 1 },
    { pk: `MACHINE#${machineId}`, sk: "STATUS#host#w1", schema_version: 1 },
  ];
  for (let seq = 0; seq < chunks; seq += 1) rows.push({ pk: `MACHINE#${machineId}`, sk: `SESSION#host#w1#CHUNK#${String(seq).padStart(16, "0")}`, schema_version: 1 });
  for (const row of rows) table.seed("local", row);
  return rows.length;
}

function seedFlag(table: FakeTable, machineId: string, userId: string, deletedAtMs: number): void {
  table.seed("local", writeRow(purgeMarkCodec, { schema_version: 1, incarnation: INCARNATION, machine_id: machineId, user_id: userId, deleted_at: iso(deletedAtMs), purge_pending: "1" }));
}

function seedUserMark(table: FakeTable, userId: string, requestedAtMs: number): void {
  table.seed("local", writeRow(userPurgeMarkCodec, { schema_version: 1, incarnation: INCARNATION, user_id: userId, requested_at: iso(requestedAtMs), purge_pending: "1" }));
}

// 利用者の持ち主のパーティションの行（マシン・接続・マシンの数）
function seedOwner(table: FakeTable, userId: string, machines: readonly { id: string; state?: MachineRow["state"] }[]): void {
  for (const m of machines) {
    table.seed("local", writeRow(machineCodec, machineRowOf(userId, m.id, m.state ?? "online")));
    table.seed(
      "local",
      writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: userId, machine_id: m.id, connection_id: `conn-${m.id.slice(-2)}`, connected_at: iso(NOW), expire_at: 2_000_000_000 }),
    );
  }
  table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: userId, active: machines.length }));
}

const rowsOf = (table: FakeTable, pk: string) => table.rows("local").filter((row) => row["pk"] === pk);
const writeSizes = (table: FakeTable) => table.transactions.map((items) => items.length);

describe("purgeMachine", () => {
  it("手元の会話・末尾・状態・チャンクの行を消してからフラグを消し、持ち主のパーティションのマシンの行は残す", async () => {
    const h = harness();
    seedOwner(h.table, USER, [{ id: M1 }]);
    seedFlag(h.table, M1, USER, NOW - 1000);
    seedConversation(h.table, M1, 3);
    seedConversation(h.table, M2, 2);
    const result = await purgeMachine(h.deps, M1 as Mch, () => 60_000);
    expect(result).toBe("done");
    expect(rowsOf(h.table, `MACHINE#${M1}`)).toEqual([]);
    expect(rowsOf(h.table, `MACHINE#${M2}`)).toHaveLength(5);
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${M1}` })).toBeDefined();
  });

  it("行が 0 件（フラグだけ）なら、フラグを消して終わる", async () => {
    const h = harness();
    seedFlag(h.table, M1, USER, NOW);
    expect(await purgeMachine(h.deps, M1 as Mch, () => 60_000)).toBe("done");
    expect(rowsOf(h.table, `MACHINE#${M1}`)).toEqual([]);
    expect(writeSizes(h.table)).toEqual([1]);
  });

  it("25 件ちょうどは 1 回の書き込みで消え、26 件は 25 件と 1 件に分かれ、最後にフラグを別に消す", async () => {
    const exact = harness();
    seedFlag(exact.table, M1, USER, NOW);
    seedConversation(exact.table, M1, 22);
    expect(rowsOf(exact.table, `MACHINE#${M1}`)).toHaveLength(26);
    expect(await purgeMachine(exact.deps, M1 as Mch, () => 60_000)).toBe("done");
    expect(writeSizes(exact.table)).toEqual([25, 1]);

    const over = harness();
    seedFlag(over.table, M1, USER, NOW);
    seedConversation(over.table, M1, 23);
    expect(await purgeMachine(over.deps, M1 as Mch, () => 60_000)).toBe("done");
    expect(writeSizes(over.table)).toEqual([25, 1, 1]);
    expect(rowsOf(over.table, `MACHINE#${M1}`)).toEqual([]);
  });

  it("途中の障害ではフラグを残して partial を返し、次の呼び出しが残りを消す", async () => {
    const h = harness();
    seedFlag(h.table, M1, USER, NOW);
    seedConversation(h.table, M1, 50);
    const flaky = { ...h.deps, db: failingWrites(h.deps.db, { nth: 2 }) };
    expect(await purgeMachine(flaky, M1 as Mch, () => 60_000)).toBe("partial");
    // 1 回目の 25 件は消え、フラグと残りが残る
    expect(rowsOf(h.table, `MACHINE#${M1}`)).toHaveLength(54 - 25);
    expect(h.table.row("local", { pk: `MACHINE#${M1}`, sk: "PURGE" })).toBeDefined();
    expect(await purgeMachine(h.deps, M1 as Mch, () => 60_000)).toBe("done");
    expect(rowsOf(h.table, `MACHINE#${M1}`)).toEqual([]);
  });

  it("関数の残り時間が 30 秒を切ったら、何も消さずに partial を返す", async () => {
    const h = harness();
    seedFlag(h.table, M1, USER, NOW);
    seedConversation(h.table, M1, 2);
    expect(await purgeMachine(h.deps, M1 as Mch, () => 29_999)).toBe("partial");
    expect(h.table.transactions).toEqual([]);
    expect(await purgeMachine(h.deps, M1 as Mch, () => 30_000)).toBe("done");
  });
});

describe("purgeRetiredMachines", () => {
  it("フラグの立つマシンだけを消し、数と info だけをログに出す", async () => {
    const h = harness();
    seedFlag(h.table, M1, USER, NOW - 1000);
    seedFlag(h.table, M2, USER, NOW - 2000);
    seedConversation(h.table, M1, 2);
    seedConversation(h.table, M2, 1);
    // フラグの無いマシン（登録中）の会話は触らない
    seedConversation(h.table, M3, 4);
    const report = await purgeRetiredMachines(h.deps);
    expect(report).toEqual({ pulled: 2, done: 2, left: 0, overdue: 0 });
    expect(rowsOf(h.table, `MACHINE#${M1}`)).toEqual([]);
    expect(rowsOf(h.table, `MACHINE#${M2}`)).toEqual([]);
    expect(rowsOf(h.table, `MACHINE#${M3}`)).toHaveLength(7);
    const all = h.lines.join("\n");
    expect(h.records().some((r) => r["level"] === "info")).toBe(true);
    expect(h.records().some((r) => r["level"] === "error")).toBe(false);
    for (const secret of [M1, M2, USER, "secret-machine-name"]) expect(all).not.toContain(secret);
  });

  it("フラグを立ててから 24 時間ちょうどは error を出さず、1 ミリ秒超えると件数を error に出す", async () => {
    const exact = harness();
    seedFlag(exact.table, M1, USER, NOW - DAY_MS);
    seedConversation(exact.table, M1, 1);
    const stuckExact = { ...exact.deps, db: failingWrites(exact.deps.db, { nth: 1, from: true }) };
    expect(await purgeRetiredMachines(stuckExact)).toEqual({ pulled: 1, done: 0, left: 1, overdue: 0 });
    expect(exact.records().some((r) => r["level"] === "error")).toBe(false);

    const over = harness();
    seedFlag(over.table, M1, USER, NOW - DAY_MS - 1);
    seedFlag(over.table, M2, USER, NOW - 5000);
    seedConversation(over.table, M1, 1);
    seedConversation(over.table, M2, 1);
    const stuckOver = { ...over.deps, db: failingWrites(over.deps.db, { nth: 1, from: true }) };
    expect(await purgeRetiredMachines(stuckOver)).toEqual({ pulled: 2, done: 0, left: 2, overdue: 1 });
    const errors = over.records().filter((r) => r["level"] === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ overdue: 1 });
    expect(over.lines.join("\n")).not.toContain(M1);
  });

  it("残り時間が足りず消さずに回したマシンも、24 時間を超えていれば件数を error に出す。会話は消さない", async () => {
    const h = harness({ remainingMs: () => 29_999 });
    seedFlag(h.table, M1, USER, NOW - DAY_MS - 1);
    seedFlag(h.table, M2, USER, NOW - 1000);
    seedConversation(h.table, M1, 1);
    expect(await purgeRetiredMachines(h.deps)).toEqual({ pulled: 2, done: 0, left: 2, overdue: 1 });
    expect(h.table.transactions).toEqual([]);
    expect(rowsOf(h.table, `MACHINE#${M1}`)).toHaveLength(5);
    const errors = h.records().filter((r) => r["level"] === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ overdue: 1 });
    expect(h.lines.join("\n")).not.toContain(M1);
  });

  it("確かめる残り時間も足りなければ、確かめられなかった数を warn に出す", async () => {
    const h = harness({ remainingMs: () => 4_999 });
    seedFlag(h.table, M1, USER, NOW - DAY_MS - 1);
    expect(await purgeRetiredMachines(h.deps)).toEqual({ pulled: 1, done: 0, left: 1, overdue: 0 });
    expect(h.records().filter((r) => r["level"] === "warn")).toEqual([expect.objectContaining({ unchecked: 1 })]);
  });

  it("消せたマシンは 24 時間を超えていても残る件数に数えない", async () => {
    const h = harness();
    seedFlag(h.table, M1, USER, NOW - 3 * DAY_MS);
    seedConversation(h.table, M1, 1);
    expect(await purgeRetiredMachines(h.deps)).toEqual({ pulled: 1, done: 1, left: 0, overdue: 0 });
    expect(h.records().some((r) => r["level"] === "error")).toBe(false);
  });
});

describe("purgeUser", () => {
  it("行を分けた新しい形のマシンも登録解除し、次の回に分けた行ごと消す", async () => {
    const h = harness({ buildRetire });
    seedOwner(h.table, USER, [{ id: M1 }]);
    splitStored(h.table, { pk: `USER#${USER}`, sk: `MACHINE#${M1}` });
    seedUserMark(h.table, USER, NOW - 1000);

    expect(await purgeUser(h.deps, USER as Usr, () => 60_000)).toBe("partial");
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${M1}` })).toMatchObject({ schema_version: 2, state: "deleted", removal_kind: "owner_deleted" });
    expect(await purgeMachine(h.deps, M1 as Mch, () => 60_000)).toBe("done");
    expect(await purgeUser(h.deps, USER as Usr, () => 60_000)).toBe("done");
    expect(rowsOf(h.table, `USER#${USER}`)).toEqual([]);
  });

  it("2 台のマシンを持つ利用者は、1 回目にマシンを owner_deleted で登録解除して接続を切り、会話が消えた次の回にパーティションの行と削除待ちの行を消す", async () => {
    const h = harness();
    seedOwner(h.table, USER, [{ id: M1 }, { id: M2 }]);
    seedOwner(h.table, OTHER_USER, [{ id: M3 }]);
    seedUserMark(h.table, USER, NOW - 1000);
    seedConversation(h.table, M1, 2);
    seedConversation(h.table, M2, 2);

    expect(await purgeUser(h.deps, USER as Usr, () => 60_000)).toBe("partial");
    for (const id of [M1, M2]) {
      const row = h.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${id}` });
      expect(row).toMatchObject({ state: "deleted", removal_kind: "owner_deleted" });
      expect(h.table.row("local", { pk: `USER#${USER}`, sk: `CONNECTION#${id}` })).toBeUndefined();
      expect(h.table.row("local", { pk: `MACHINE#${id}`, sk: "PURGE" })).toBeDefined();
    }
    expect([...h.closed].sort()).toEqual([`conn-${M1.slice(-2)}`, `conn-${M2.slice(-2)}`].sort());
    // マシンのフラグが残る間は、マシンの行も削除待ちの行も消さない
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: "PURGE_USER" })).toBeDefined();
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${M1}` })).toBeDefined();
    expect(rowsOf(h.table, `MACHINE#${M1}`).length).toBeGreaterThan(1);

    // 同じ回の後半（登録解除したマシンの分）で会話を消す
    expect(await purgeRetiredMachines(h.deps)).toMatchObject({ done: 2, left: 0 });
    expect(await purgeUser(h.deps, USER as Usr, () => 60_000)).toBe("done");
    expect(rowsOf(h.table, `USER#${USER}`)).toEqual([]);
    expect(rowsOf(h.table, `MACHINE#${M1}`)).toEqual([]);
    expect(rowsOf(h.table, `MACHINE#${M2}`)).toEqual([]);
    // ほかの利用者の行は触らない
    expect(rowsOf(h.table, `USER#${OTHER_USER}`)).toHaveLength(3);
  });

  it("マシンが 0 台の利用者は、1 回目で行と削除待ちの行を消し終える", async () => {
    const h = harness();
    h.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: USER, active: 0 }));
    seedUserMark(h.table, USER, NOW);
    expect(await purgeUser(h.deps, USER as Usr, () => 60_000)).toBe("done");
    expect(rowsOf(h.table, `USER#${USER}`)).toEqual([]);
  });

  it("登録待ちのマシンも登録解除する", async () => {
    const h = harness();
    seedOwner(h.table, USER, [{ id: M1, state: "pending" }]);
    seedUserMark(h.table, USER, NOW);
    expect(await purgeUser(h.deps, USER as Usr, () => 60_000)).toBe("partial");
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${M1}` })).toMatchObject({ state: "deleted", removal_kind: "owner_deleted" });
  });

  it("登録解除が条件に外れたマシンは次の回に回し、ほかのマシンは登録解除する。次の回に読み直して登録解除する", async () => {
    const h = harness({ buildRetire: fakeBuildRetire([M1]) });
    seedOwner(h.table, USER, [{ id: M1 }, { id: M2 }]);
    seedUserMark(h.table, USER, NOW);
    expect(await purgeUser(h.deps, USER as Usr, () => 60_000)).toBe("partial");
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${M1}` })).toMatchObject({ state: "online" });
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${M2}` })).toMatchObject({ state: "deleted" });
    expect(h.closed).toEqual([`conn-${M2.slice(-2)}`]);
    expect(h.table.row("local", { pk: `MACHINE#${M1}`, sk: "PURGE" })).toBeUndefined();

    const next = { ...h.deps, buildRetire: fakeBuildRetire() };
    expect(await purgeUser(next, USER as Usr, () => 60_000)).toBe("partial");
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${M1}` })).toMatchObject({ state: "deleted" });
  });

  it("マシンのフラグが残る間は、すでに登録解除したマシンの行を消さない", async () => {
    const h = harness();
    seedOwner(h.table, USER, [{ id: M1, state: "deleted" }]);
    seedFlag(h.table, M1, USER, NOW);
    seedUserMark(h.table, USER, NOW);
    expect(await purgeUser(h.deps, USER as Usr, () => 60_000)).toBe("partial");
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${M1}` })).toBeDefined();
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: "PURGE_USER" })).toBeDefined();
    expect(h.table.transactions).toEqual([]);
  });

  it("消す途中で失敗したら削除待ちの行を残して partial を返し、次の回が続きを消す", async () => {
    const h = harness();
    h.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: USER, active: 0 }));
    for (let i = 0; i < 30; i += 1) h.table.seed("local", { pk: `USER#${USER}`, sk: `CONNECTION#mch_01935b4e-7c2a-7d10-8f3e-${String(i).padStart(12, "0")}`, schema_version: 1 });
    seedUserMark(h.table, USER, NOW);
    const flaky = { ...h.deps, db: failingWrites(h.deps.db, { nth: 2 }) };
    expect(await purgeUser(flaky, USER as Usr, () => 60_000)).toBe("partial");
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: "PURGE_USER" })).toBeDefined();
    expect(rowsOf(h.table, `USER#${USER}`).length).toBeGreaterThan(1);
    expect(await purgeUser(h.deps, USER as Usr, () => 60_000)).toBe("done");
    expect(rowsOf(h.table, `USER#${USER}`)).toEqual([]);
  });
});

describe("purgeDeletedUsers", () => {
  it("利用者の削除待ちの行だけを引き、マシンのフラグを引かない", async () => {
    const h = harness();
    seedOwner(h.table, USER, [{ id: M1 }]);
    seedUserMark(h.table, USER, NOW - 1000);
    // 別の利用者のマシンのフラグ（この仕事は引かない）
    seedFlag(h.table, M3, OTHER_USER, NOW - 1000);
    seedConversation(h.table, M3, 2);
    const report = await purgeDeletedUsers(h.deps);
    expect(report).toEqual({ pulled: 1, retired: 1, done: 0, left: 1, overdue: 0 });
    expect(rowsOf(h.table, `MACHINE#${M3}`)).toHaveLength(6);
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${M1}` })).toMatchObject({ state: "deleted" });
    const all = h.lines.join("\n");
    for (const secret of [USER, M1, "secret-machine-name"]) expect(all).not.toContain(secret);
  });

  it("依頼から 24 時間ちょうどは error を出さず、超えると件数を error に出す", async () => {
    const exact = harness();
    seedOwner(exact.table, USER, [{ id: M1 }]);
    seedUserMark(exact.table, USER, NOW - DAY_MS);
    expect((await purgeDeletedUsers(exact.deps)).overdue).toBe(0);
    expect(exact.records().some((r) => r["level"] === "error")).toBe(false);

    const over = harness();
    seedOwner(over.table, USER, [{ id: M1 }]);
    seedUserMark(over.table, USER, NOW - DAY_MS - 1);
    expect((await purgeDeletedUsers(over.deps)).overdue).toBe(1);
    const errors = over.records().filter((r) => r["level"] === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ overdue: 1 });
  });

  it("残り時間が足りず消さずに回した利用者も、依頼から 24 時間を超えていれば件数を error に出す。マシンは登録解除しない", async () => {
    const h = harness({ remainingMs: () => 29_999 });
    seedOwner(h.table, USER, [{ id: M1 }]);
    seedUserMark(h.table, USER, NOW - DAY_MS - 1);
    expect(await purgeDeletedUsers(h.deps)).toEqual({ pulled: 1, retired: 0, done: 0, left: 1, overdue: 1 });
    expect(h.table.transactions).toEqual([]);
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${M1}` })).toMatchObject({ state: "online" });
    const errors = h.records().filter((r) => r["level"] === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ overdue: 1 });
    expect(h.lines.join("\n")).not.toContain(USER);
  });

  it("消し終えた利用者は残る件数にも 24 時間超の件数にも数えない", async () => {
    const h = harness();
    h.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: USER, active: 0 }));
    seedUserMark(h.table, USER, NOW - 3 * DAY_MS);
    expect(await purgeDeletedUsers(h.deps)).toEqual({ pulled: 1, retired: 0, done: 1, left: 0, overdue: 0 });
    expect(h.records().some((r) => r["level"] === "error")).toBe(false);
  });
});

// NOTE: 現状固定（#801 のリファクタリングの前に、削除待ちの対象を順に消す 2 つの仕事の分岐を固定する）。根拠は仕様でなく今の出力
describe("削除待ちの対象を順に消す仕事の分岐（現状固定）", () => {
  // 索引に載るが、ID の形が違う削除待ちの行
  const seedBadMark = (table: FakeTable, sk: "PURGE" | "PURGE_USER", column: "machine_id" | "user_id"): void => {
    table.seed("local", { pk: `BAD#${sk}`, sk, schema_version: 1, purge_pending: "1", [column]: "not-an-id" });
  };
  // 索引から引いた後に、削除待ちの行が別の回で消えた形（強い整合の get が null を返す）
  const markGone = (db: Db, sk: string): Db => ({
    ...db,
    async get(tbl, key, consistent) {
      if (key.sk === sk) return null;
      return db.get(tbl, key, consistent);
    },
  });

  it("purgeRetiredMachines: ID の形が違う行は残る数に、削除待ちの行が消えていれば消し終えた数に数える", async () => {
    const bad = harness();
    seedBadMark(bad.table, "PURGE", "machine_id");
    expect(await purgeRetiredMachines(bad.deps)).toEqual({ pulled: 1, done: 0, left: 1, overdue: 0 });
    expect(bad.table.transactions).toEqual([]);

    const gone = harness();
    seedFlag(gone.table, M1, USER, NOW - 3 * DAY_MS);
    seedConversation(gone.table, M1, 1);
    expect(await purgeRetiredMachines({ ...gone.deps, db: markGone(gone.deps.db, "PURGE") })).toEqual({ pulled: 1, done: 1, left: 0, overdue: 0 });
    expect(rowsOf(gone.table, `MACHINE#${M1}`)).toHaveLength(5);
  });

  it("purgeRetiredMachines: 途中の失敗の名前を info と error の failures に出す", async () => {
    const h = harness();
    seedFlag(h.table, M1, USER, NOW - DAY_MS - 1);
    seedConversation(h.table, M1, 1);
    expect(await purgeRetiredMachines({ ...h.deps, db: failingWrites(h.deps.db, { nth: 1, from: true }) })).toEqual({ pulled: 1, done: 0, left: 1, overdue: 1 });
    expect(h.records().map((r) => [r["level"], r["failures"]])).toEqual([
      ["info", ["WriteUnavailableError"]],
      ["error", ["WriteUnavailableError"]],
    ]);
  });

  it("purgeDeletedUsers: ID の形が違う行は残る数に、削除待ちの行が消えていれば消し終えた数に数える", async () => {
    const bad = harness();
    seedBadMark(bad.table, "PURGE_USER", "user_id");
    expect(await purgeDeletedUsers(bad.deps)).toEqual({ pulled: 1, retired: 0, done: 0, left: 1, overdue: 0 });
    expect(bad.table.transactions).toEqual([]);

    const gone = harness();
    seedOwner(gone.table, USER, [{ id: M1 }]);
    seedUserMark(gone.table, USER, NOW - 3 * DAY_MS);
    expect(await purgeDeletedUsers({ ...gone.deps, db: markGone(gone.deps.db, "PURGE_USER") })).toEqual({ pulled: 1, retired: 0, done: 1, left: 0, overdue: 0 });
    expect(gone.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${M1}` })).toMatchObject({ state: "online" });
  });

  it("purgeDeletedUsers: 途中の失敗の名前を info と error の failures に出す", async () => {
    const h = harness();
    seedOwner(h.table, USER, [{ id: M1 }]);
    seedUserMark(h.table, USER, NOW - DAY_MS - 1);
    expect(await purgeDeletedUsers({ ...h.deps, db: failingWrites(h.deps.db, { nth: 1, from: true }) })).toEqual({ pulled: 1, retired: 0, done: 0, left: 1, overdue: 1 });
    expect(h.records().map((r) => [r["level"], r["failures"]])).toEqual([
      ["info", ["WriteUnavailableError"]],
      ["error", ["WriteUnavailableError"]],
    ]);
  });
});

describe("createScheduledHandler", () => {
  const context = { getRemainingTimeInMillis: () => 60_000 } as unknown as Context;

  it("利用者の分を先に、登録解除したマシンの分を後に呼ぶ（同じ回のうちに登録解除したマシンの会話を消し始める）", async () => {
    const h = harness();
    seedOwner(h.table, USER, [{ id: M1 }]);
    seedUserMark(h.table, USER, NOW);
    seedConversation(h.table, M1, 2);
    const { remainingMs: _unused, ...deps } = h.deps;
    await createScheduledHandler(deps)({}, context);
    // 1 回の起動で、登録解除（利用者の分）と会話の削除（マシンの分）が済む
    expect(h.table.row("local", { pk: `USER#${USER}`, sk: `MACHINE#${M1}` })).toMatchObject({ state: "deleted" });
    expect(rowsOf(h.table, `MACHINE#${M1}`)).toEqual([]);
    // 利用者の行と削除待ちは、次の回に消える
    await createScheduledHandler(deps)({}, context);
    expect(rowsOf(h.table, `USER#${USER}`)).toEqual([]);
  });

  it("仕事が投げても関数は正常に終わり、error をログに出して次の仕事を続ける", async () => {
    const h = harness();
    seedFlag(h.table, M1, USER, NOW);
    seedConversation(h.table, M1, 1);
    const base = h.deps.db;
    const broken: Db = {
      ...base,
      async queryIndex(table, index, keyCond, opts) {
        if (keyCond.sort?.op === "=" && keyCond.sort.value === "PURGE_USER") throw new Error("想定の外の障害");
        return base.queryIndex(table, index, keyCond, opts);
      },
    };
    const { remainingMs: _unused, ...deps } = { ...h.deps, db: broken };
    await expect(createScheduledHandler(deps)({}, context)).resolves.toBeUndefined();
    expect(h.records().some((r) => r["level"] === "error")).toBe(true);
    // 利用者の分が投げても、マシンの分は動く
    expect(rowsOf(h.table, `MACHINE#${M1}`)).toEqual([]);
  });

  it("移したかアーカイブしたプロジェクトのシークレットを消す仕事を、残り時間の見方を添えて呼ぶ", async () => {
    const seen: boolean[] = [];
    const h = harness({ purgeMovedSecrets: async (outOfTime) => void seen.push(outOfTime()) });
    const { remainingMs: _unused, ...deps } = h.deps;
    await createScheduledHandler(deps)({}, context);
    await createScheduledHandler(deps)({}, { getRemainingTimeInMillis: () => 10_000 } as unknown as Context);
    // 残り時間が 30 秒を切れば、止めて次の回へ回すよう伝える
    expect(seen).toEqual([false, true]);
  });

  it("仕事の中でセッションの状態が変わると、仕事の名前と変わる前と後の行を残す（#2886）", async () => {
    const key = { pk: `MACHINE#${M1}`, sk: "CONTAINER#acme" };
    const h = harness({
      settleTransfers: async () => {
        await writeAtomically(h.deps.db, [{ table: "local", op: "delete", key, condition: cond.notExists("pk"), onConflict: "fail", stateChange: { from: "running", to: "stopping" } }]);
      },
    });
    const { remainingMs: _unused, ...deps } = h.deps;
    await createScheduledHandler(deps)({}, context);
    expect(h.records().filter((r) => "state_from" in r)).toMatchObject([{ [F.job]: "settle_transfers", [F.stateFrom]: "running", [F.stateTo]: "stopping" }]);
  });

  it("起こしの本文の形に依らず投げない", async () => {
    const h = harness();
    const { remainingMs: _unused, ...deps } = h.deps;
    await expect(createScheduledHandler(deps)(null, context)).resolves.toBeUndefined();
  });
});

describe("再開用のコピー（session-move.md の「置き場と消える時」）", () => {
  const DEADLINE_MS = 3 * DAY_MS;
  const seedCarry = (table: FakeTable, machineId: string, session: number, createdMs: number): string => {
    const session_id = `ses_01935b4e-7c2a-7d10-8f3e-${String(session).padStart(12, "0")}`;
    const created_at = iso(createdMs);
    table.seed("local", writeRow(sessionCarryCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id: machineId as Mch, session_id: session_id as `ses_${string}`, generation: 1, first_bytes: 7, rest_bytes: null, omitted: 0, recipients: [M3 as Mch], created_at, purge_pending: "1", expire_at: sessionCarryExpireAt({ created_at }) }));
    return session_id;
  };
  const objectsOf = () => {
    const removed: string[] = [];
    return { removed, store: { uploadTarget: async () => ({ url: "", fields: {} }), downloadUrl: async () => "", remove: async (key: string) => void removed.push(key) } };
  };

  it("期限の過ぎたコピーだけを索引から引いて、置き場の 2 つの分と行を消す", async () => {
    const { removed, store } = objectsOf();
    const h: Harness = harness({ purgeExpiredCarries: (pending, outOfTime) => purgeExpiredCarries({ store, log: h.deps.log }, h.deps.db, pending, NOW, outOfTime) });
    const old = seedCarry(h.table, M1, 1, NOW - DEADLINE_MS);
    const fresh = seedCarry(h.table, M1, 2, NOW - DEADLINE_MS + 1);
    await createScheduledHandler(h.deps)({}, { getRemainingTimeInMillis: () => 60_000 } as Context);
    expect(removed.sort()).toEqual(["first", "rest"].map((part) => `${M1}/${old}/1-${NOW - DEADLINE_MS}/${part}`));
    expect(h.table.rows("local").map((row) => row["sk"]).filter((sk) => sk !== "MARK")).toEqual([`CARRY#${fresh}`]);
  });

  it("登録を解除したマシンで続いていた相談の、元の PC に残した会話は、マシンの行を消す前に消す。消せない回は行を残す", async () => {
    let isReachable = false;
    const seen: number[] = [];
    const h: Harness = harness({
      purgeLeftConsultations: async (machineId) => {
        if (!isReachable) throw new Error("表に届かない");
        seen.push(h.table.rows("local").filter((row) => row["pk"] === `MACHINE#${machineId}`).length);
      },
    });
    seedFlag(h.table, M1, USER, NOW);
    const rows = seedConversation(h.table, M1, 1);
    expect(await purgeMachine(h.deps, M1, () => 60_000)).toBe("partial");
    isReachable = true;
    expect(await purgeMachine(h.deps, M1, () => 60_000)).toBe("done");
    expect(seen).toEqual([rows + 1]);
  });

  it("登録を解除したマシンのコピーは、行を消す前に置き場から消す。消せない回は行を残す", async () => {
    const { removed, store } = objectsOf();
    let isReachable = false;
    const h: Harness = harness({
      removeCarries: async (machineId) => {
        if (!isReachable) throw new Error("置き場に届かない");
        await removeMachineCarries(store, h.deps.db, machineId);
      },
    });
    seedFlag(h.table, M1, USER, NOW);
    const session = seedCarry(h.table, M1, 1, NOW);
    expect(await purgeMachine(h.deps, M1, () => 60_000)).toBe("partial");
    expect(h.table.row("local", { pk: `MACHINE#${M1}`, sk: `CARRY#${session}` })).toBeDefined();
    isReachable = true;
    expect(await purgeMachine(h.deps, M1, () => 60_000)).toBe("done");
    expect(removed).toHaveLength(2);
    expect(h.table.rows("local")).toEqual([]);
  });
});

describe("つながらない PC の見張り", () => {
  it("索引から見張りの行だけを引いて渡し、行は消さない", async () => {
    const watched: unknown[] = [];
    const h = harness({ noticeSilentFronts: async (rows) => void watched.push(...rows.map(({ sk, machine_id, user_id }) => ({ sk, machine_id, user_id }))) });
    await writeAtomically(h.deps.db, [frontWatchWrite({ machine_id: M1, user_id: USER })]);
    await createScheduledHandler(h.deps)({}, { getRemainingTimeInMillis: () => 60_000 } as Context);
    expect(watched).toEqual([{ sk: "FRONTCHECK", machine_id: M1, user_id: USER }]);
    expect(h.table.row("local", { pk: `MACHINE#${M1}`, sk: "FRONTCHECK" })).not.toBeNull();
  });
});
