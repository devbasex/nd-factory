import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, type LocalSessionRow, machineCodec, machineKey, type MachineRow, purgeMarkCodec, userPurgeMarkCodec } from "@nd-factory/contracts/rows/local";
import { TABLES } from "@nd-factory/contracts/tables";
import { createClock } from "@nd-factory/core/clock";
import type { Db, KeyCondition, Page, QueryOptions, StoredRow } from "@nd-factory/core/db";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { purgeDeletedUsers, purgeRetiredMachines, type ScheduledDeps } from "../../src/entries/scheduled-fn.ts";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { splitConversations } from "./conversation-split.ts";
import { human, id, MCH, MCH2, OWNER, world } from "./world.ts";

// 手元の会話のテーブルの索引に写す列が、その索引を読む処理の使う列だけであること（#3572。issues/3522/design.md の決定 5）。
// 写した列だけを返す索引で読み、どの列も写さなければ答えが変わり、写す列のほかを足しても答えが変わらないことを確かめる

const NOW = Date.parse("2026-12-11T03:04:05.000Z");
const INCARNATION = "5b9e2c4a-7d1f-4e3b-8a6c-0f2d4e6a8b1c";
const iso = (ms: number) => new Date(ms).toISOString();

type Columns = readonly string[] | "all";

/** 索引 name が columns だけを返す表。ほかの読みはそのまま */
function projecting(db: Db, table: FakeTable, name: string, columns: Columns): void {
  const spec = TABLES.local.indexes.find((index) => index.name === name)!;
  const keys = ["pk", "sk", spec.partitionKey, spec.sortKey];
  const { queryIndex, queryNewIndex } = db;
  const pageOf = async ({ partition, sort }: KeyCondition): Promise<Page> => {
    const isWanted = (sk: unknown) => sort === undefined || (sort.op === "begins_with" ? String(sk).startsWith(sort.value) : sort.op === "=" && sk === sort.value);
    const rows = table.rows("local").filter((row) => row[spec.partitionKey] === partition.value && row[spec.sortKey ?? "sk"] !== undefined && isWanted(row["sk"]));
    return { items: rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => columns === "all" || keys.includes(column) || columns.includes(column))) as StoredRow), lastKey: null };
  };
  Object.assign(db, {
    queryIndex: (tbl: "local", index: "purge-pending", key: KeyCondition, opts: QueryOptions) => (index === (name as string) ? pageOf(key) : queryIndex(tbl, index, key, opts)),
    queryNewIndex: (tbl: "local", index: string, key: KeyCondition, opts: QueryOptions) => (index === name ? pageOf(key) : queryNewIndex(tbl, index, key, opts)),
  });
}

const sessionOf = (over: Partial<LocalSessionRow>) =>
  writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id: MCH, container_id: "dev-1", session_id: "talk-1", name: "acme", role: "conductor", started_at: iso(NOW - 60_000), files: {}, next_seq: 0, expire_at: 1_900_000_000, ...over });

/** 会話の一覧の答え。どの列も既定と違う値を持つ会話と、ほかの PC の同じコンテナの ID の会話を置く */
async function sessionsWith(name: string, columns: Columns, item: object): Promise<unknown> {
  const w = world();
  const places = [{ container_id: "dev-1", container_name: "acme", state: "running" as const, last_seen_at: iso(NOW) }];
  const machine = w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  w.table.seed("local", { ...machine, ...machineKey(machine), places, sessions_listed: true } as never);
  const talk: Partial<LocalSessionRow> = {
    listed_container_id: "dev-1",
    container_name: "acme-dev",
    last_chunk_at: iso(NOW),
    ndf_version: "12.20.4",
    open_questions: [`${"0123456789abcdef".repeat(2)}-1`],
    state: { kind: "asking", at: iso(NOW) },
    continues: "talk-0",
  };
  for (const row of [talk, { session_id: "talk-1", agent_id: "agent1" }, { container_id: "dev-2", session_id: "talk-2" }, { machine_id: MCH2, agent_id: "agent2" }]) w.table.seed("local", sessionOf(row));
  splitConversations(w.table, (sk) => !sk.includes("dev-2"));
  projecting(w.db, w.table, name, columns);
  return w.read(human(OWNER), "local_sessions.list", item);
}

/** 登録を解除した PC と、退会した人の片付けの結果 */
async function purgedWith(name: string, columns: Columns): Promise<unknown> {
  const table = fakeTable();
  const [retired, left] = [id("mch", 11), id("usr", 11)];
  table.seed("local", writeRow(purgeMarkCodec, { schema_version: 1, incarnation: INCARNATION, machine_id: retired, user_id: OWNER, deleted_at: iso(NOW), purge_pending: "1" }));
  table.seed("local", writeRow(userPurgeMarkCodec, { schema_version: 1, incarnation: INCARNATION, user_id: left, requested_at: iso(NOW), purge_pending: "1" }));
  table.seed("local", writeRow(machineCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: left, machine_id: id("mch", 12), name: "acme", fingerprint: "fp", token_sha256: { current: "a".repeat(64), retired: [] }, recent_jtis: [], state: "deleted", created_at: iso(NOW) }));
  const db = { ...table.db };
  projecting(db, table, name, columns);
  const nothing = async () => {};
  const deps: ScheduledDeps = {
    db,
    clock: createClock(() => NOW),
    log: createLogger({ request_id: "scheduled", fn: "scheduled-fn", endpoint: "scheduled" }, () => {}),
    remainingMs: () => 60_000,
    buildRetire: () => [],
    closeApprovals: nothing,
    closeEditors: nothing,
    removeCarries: nothing,
    purgeLeftConsultations: nothing,
    purgeExpiredCarries: nothing,
    noticeSilentMachines: nothing,
    noticeSilentFronts: nothing,
    settleTransfers: nothing,
    purgeMovedSecrets: nothing,
    closeConnection: nothing,
  };
  await purgeRetiredMachines(deps);
  await purgeDeletedUsers(deps);
  return table.rows("local").map((row) => `${String(row["pk"])}/${String(row["sk"])}`);
}

// 索引と、それを読む処理。索引を足したら、読む処理をここに足す
const READERS: Readonly<Record<string, (columns: Columns) => Promise<unknown>>> = {
  "purge-pending": (columns) => purgedWith("purge-pending", columns),
  "local-sessions": (columns) => sessionsWith("local-sessions", columns, { state: "ended" }),
  "container-sessions": (columns) => sessionsWith("container-sessions", columns, { machine_id: MCH, container_id: "dev-1", session_id: "talk-1" }),
  "listed-sessions": (columns) => sessionsWith("listed-sessions", columns, { state: "active" }),
};

describe("手元の会話のテーブルの索引に写す列", () => {
  it("どの索引にも、読む処理の確かめがある", () => {
    expect(Object.keys(READERS).sort()).toEqual(TABLES.local.indexes.map(({ name }) => name).sort());
  });

  it.each(TABLES.local.indexes)("索引 $name は、写した列だけで、行の列を全部返したときと同じ答えになる", async ({ name, projection }) => {
    expect(await READERS[name]!(projection)).toEqual(await READERS[name]!("all"));
  });

  it.each(TABLES.local.indexes.flatMap(({ name, projection }) => projection.map((column) => ({ name, column, projection }))))("索引 $name の列 $column は、写さなければ答えが変わる", async ({ name, column, projection }) => {
    expect(await READERS[name]!(projection.filter((other) => other !== column))).not.toEqual(await READERS[name]!(projection));
  });
});
