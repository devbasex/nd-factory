import type { HeartbeatSession } from "@nd-factory/contracts/machine-endpoint";
import { localSessionCodec, type LocalSessionRow, sessionCommandsKey, statusCodec } from "@nd-factory/contracts/rows/local";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { SessionCommands } from "@nd-factory/contracts/session-commands";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { Db, TableName } from "@nd-factory/core/db";
import { describe, expect, it } from "vitest";
import { purgeConversation } from "../../src/modules/local/consultations.ts";
import { buildSessionWrites } from "../../src/modules/local/rows.ts";
import { human, INC, MCH, OWNER, uuid, world } from "./world.ts";

const AT = "2026-12-10T00:00:00.000Z";

// フロントが 5 秒ごとに読み直す操作の、1 回あたりの読み取り単位の見張り（docs/nd-factory/detail/cost.md の「読み取りの量の見張り」、#2123）。
// 偽の表の行の大きさから DynamoDB の数え方で数える（列を絞っても減らない。強整合は 4 KB ごとに 1、結果整合はその半分）。大きさは JSON の長さで見積もる

const KB = 1024;
const sizeOf = (row: unknown): number => Buffer.byteLength(JSON.stringify(row));
const unitsOf = (bytes: number, consistent: boolean): number => Math.ceil(bytes / (4 * KB)) * (consistent ? 1 : 0.5);

type World = ReturnType<typeof world>;

// 世界の Db の読みに数えを挟む。振り分けは deps の db を要求ごとに読むので、同じ物の中身を差し替える
function meterOf(w: World): { units: number } {
  const meter = { units: 0 };
  const { get, getMany, query, queryIndex } = w.db;
  const stored = (table: TableName, key: { pk: string; sk: string | null }) => w.table.rows(table).find((row) => row["pk"] === key.pk && (row["sk"] ?? null) === key.sk);
  const single = (table: TableName, key: { pk: string; sk: string | null }, consistent: boolean) => unitsOf(Math.max(1, sizeOf(stored(table, key) ?? "")), consistent);
  Object.assign(w.db, {
    get: (table, key, consistent) => {
      meter.units += single(table, key, consistent);
      return get(table, key, consistent);
    },
    getMany: (table, keys, consistent, columns) => {
      for (const key of keys) meter.units += single(table, key, consistent);
      return getMany(table, keys, consistent, columns);
    },
    query: async (table, keyCond, opts) => {
      const page = await query(table, keyCond, opts);
      meter.units += unitsOf(Math.max(1, page.items.reduce((sum, row) => sum + sizeOf(row), 0)), opts.consistent);
      return page;
    },
    queryIndex: async (table, index, keyCond, opts) => {
      const page = await queryIndex(table, index, keyCond, opts);
      meter.units += unitsOf(Math.max(1, page.items.reduce((sum, row) => sum + sizeOf(row), 0)), false);
      return page;
    },
  } satisfies Partial<Db>);
  return meter;
}

const SESSIONS = 10;
const sesOf = (n: number) => `ses_${uuid(0x100 + n)}` as const;
const conversationOf = (n: number) => ({ container_id: sesOf(n), session_id: "organizer-1" });

// NDF の Skill（44 個、説明は平均 217 バイト）を入れたセッションの大きさ
const commandsOf = (skills: number): SessionCommands => ({ skills: Array.from({ length: skills }, (_, i) => ({ name: `ndf:acme-skill-${i}`, description: "説".repeat(72) })), builtins: ["compact", "clear"] });
const NDF_SKILLS = 44;

// 動いている 10 本のセッション。使える命令は、前の形（会話の行の中）で持つ
function seeded(skills = NDF_SKILLS): World {
  const w = world();
  const expire_at = Math.floor(w.now.ms / 1000) + 30 * 86_400;
  for (let n = 0; n < SESSIONS; n += 1) {
    const where = conversationOf(n);
    const base = { schema_version: 1 as const, version: 1, incarnation: INC, machine_id: MCH, ...where, expire_at };
    w.session({ session_id: sesOf(n) });
    const row: LocalSessionRow = { ...base, name: "acme", role: "organizer", started_at: AT, files: {}, next_seq: 0, last_chunk_at: AT, commands: commandsOf(skills) };
    w.table.seed("local", writeRow(localSessionCodec, row));
    w.table.seed("local", writeRow(statusCodec, { ...base, status: { schema: 1 }, received_at: AT }));
  }
  return w;
}

const beatOf = (n: number, over: Partial<HeartbeatSession> = {}): HeartbeatSession => ({ ...conversationOf(n), name: "acme", role: "organizer", started_at: AT, ...over });
const beat = async (w: World, sessions: readonly HeartbeatSession[]): Promise<readonly TransactItem[]> => {
  const writes = await buildSessionWrites(w.db, MCH, sessions, w.now.ms, () => 30 * 86_400);
  await w.db.transactWrite(writes);
  return writes;
};
const everySession = Array.from({ length: SESSIONS }, (_, n) => beatOf(n));
const moved = async (skills?: number): Promise<World> => {
  const w = seeded(skills);
  await beat(w, everySession);
  return w;
};

const costOf = async (w: World, run: () => Promise<unknown>): Promise<number> => {
  const meter = meterOf(w);
  await run();
  return meter.units;
};
const listOf = (w: World, operation: string, item: object = {}) => costOf(w, async () => expect((await w.read(human(OWNER), operation, item)).ok).toBe(true));

describe("1 回の要求の読み取り単位", () => {
  it("動いているセッションの一覧は、使える命令を会話の行に持っていたときの半分以下になる", async () => {
    // 直す前は、セッションの状態の行も強整合で読んでいた（1 本につき 0.5 多い）。直す前のコードをこの世界で測った値は 49
    const before = (await listOf(seeded(), "local_sessions.list", { state: "active" })) + SESSIONS * 0.5;
    const after = await listOf(await moved(), "local_sessions.list", { state: "active" });
    expect({ before, after }).toEqual({ before: 49, after: 24 });
    expect(after).toBeLessThanOrEqual(before / 2);
  });

  it("ハートビートが会話の行を読む量も、半分以下になる", async () => {
    const [old, now] = [seeded(), await moved()];
    const before = await costOf(old, () => buildSessionWrites(old.db, MCH, everySession, old.now.ms, () => 1));
    const after = await costOf(now, () => buildSessionWrites(now.db, MCH, everySession, now.now.ms, () => 1));
    expect({ before, after }).toEqual({ before: 30, after: 10 });
  });

  it("一覧の量は、使える命令の数によらない", async () => {
    const few = await listOf(await moved(1), "local_sessions.list", { state: "active" });
    expect(await listOf(await moved(300), "local_sessions.list", { state: "active" })).toBe(few);
  });

  // 行に大きい列を足すか、読む行を増やすと落ちる。上限を上げるときは、cost.md の見込みを置き直す
  it.each([
    ["local_sessions.list", { state: "active" }, 30],
    ["session_containers.list", {}, 15],
    ["machines.list", {}, 5],
    ["local_messages.list", { machine_id: MCH, ...conversationOf(0) }, 10],
  ])("5 秒ごとに読み直す %s は、セッション 10 本で上限の読み取り単位に収まる", async (operation, item, limit) => {
    expect(await listOf(await moved(), operation, item)).toBeLessThanOrEqual(limit);
  });
});

describe("使える命令の行", () => {
  const COMMANDS = commandsOf(2);
  const commandsRow = (w: World) => w.table.rows("local").find((row) => row["sk"] === sessionCommandsKey({ machine_id: MCH, ...conversationOf(0) }).sk);
  const pointed = async (w: World) => (await w.read(human(OWNER), "local_sessions.list", { machine_id: MCH, ...conversationOf(0) })).items[0]?.["commands"];

  it("前の形の会話を、命令の載らないハートビートで別の行へ移し、移す前も後も同じ値を返す", async () => {
    const w = seeded(2);
    expect(await pointed(w)).toEqual(COMMANDS);
    await beat(w, [beatOf(0)]);
    expect(w.table.rows("local").find((row) => row["sk"] === `SESSION#${sesOf(0)}#organizer-1`)).not.toHaveProperty("commands");
    expect(commandsRow(w)).toMatchObject({ commands: COMMANDS });
    expect(await pointed(w)).toEqual(COMMANDS);
  });

  it("届いた命令で上書きし、載らないハートビートでは前の値を残す", async () => {
    const w = seeded(2);
    const next = commandsOf(3);
    await beat(w, [beatOf(0, { commands: next })]);
    await beat(w, [beatOf(0)]);
    expect(await pointed(w)).toEqual(next);
  });

  it("会話を消すと、使える命令の行も消える", async () => {
    const w = await moved(2);
    await purgeConversation(w.db, MCH, sesOf(0));
    expect(commandsRow(w)).toBeUndefined();
  });
});
