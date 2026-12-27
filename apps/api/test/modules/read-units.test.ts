import type { HeartbeatSession } from "@nd-factory/contracts/machine-endpoint";
import { localSessionCodec, type LocalSessionRow, sessionCommandsKey, statusCodec } from "@nd-factory/contracts/rows/local";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { SessionCommands } from "@nd-factory/contracts/session-commands";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import { describe, expect, it } from "vitest";
import { dispatch } from "@nd-factory/core/dispatch";
import { purgeConversation } from "../../src/modules/local/consultations.ts";
import { buildSessionWrites } from "../../src/modules/local/rows.ts";
import * as harness from "./machine-harness.ts";
import { busyMachine, DAY, isoOf, type Meter, meterOf, pullRequest, realWorld, RUNNING, seedApprovals, seedInputs, seedQueues, seedSessions, sesOf as realSes } from "./read-units-harness.ts";
import { human, INC, MCH, OWNER, PRJ, uuid, world } from "./world.ts";

const AT = "2026-12-10T00:00:00.000Z";

// フロントが 5 秒ごとに読み直す操作の、1 回あたりの読み取り単位の見張り（docs/nd-factory/detail/cost.md の「読み取りの量の見張り」、#2123）。
// 数え方と、実際に近い量のデータは read-units-harness.ts が持つ

type World = ReturnType<typeof world>;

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
  const meter = meterOf(w.db);
  await run();
  return meter.units;
};
const listOf = (w: World, operation: string, item: object = {}) => costOf(w, async () => expect((await w.read(human(OWNER), operation, item)).ok).toBe(true));

describe("1 回の要求の読み取り単位", () => {
  it("動いているセッションの一覧は、使える命令を会話の行に持っていたときより、会話 1 本あたり 2 単位少ない", async () => {
    const before = await listOf(seeded(), "local_sessions.list", { state: "active" });
    const after = await listOf(await moved(), "local_sessions.list", { state: "active" });
    expect({ before, after }).toEqual({ before: 46, after: 26 });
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

// 操作の名前・要求の要素・データ・検証環境で測った 1 回あたりの値（#2940）・直す前のコード（208f20e604）をこのデータで測った値・今の値・上限。
// 行に大きい列を足すか、読む行を増やすと落ちる。今の値を変えたら、cost.md の見込みの表も置き直す
type Real = { readonly operation: string; readonly measured: number; readonly before: number; readonly after: number; readonly limit: number; readonly seed: () => Promise<{ readonly w: World; readonly items: readonly object[] }> };
const REAL: readonly Real[] = [
  { operation: "local_sessions.list", measured: 165, before: 149.5, after: 57.5, limit: 65, seed: async () => ({ w: realWorld(), items: [{ state: "active" }] }) },
  {
    operation: "session_messages.list",
    measured: 94,
    before: 104,
    after: 42.5,
    limit: 50,
    seed: async () => {
      const w = realWorld();
      seedInputs(w, 100);
      return { w, items: [{ machine_id: MCH, session_id: realSes(0) }] };
    },
  },
  {
    operation: "session_queues.list",
    measured: 116,
    before: 99,
    after: 36,
    limit: 45,
    seed: async () => {
      const w = realWorld();
      return { w, items: seedQueues(w) };
    },
  },
  {
    operation: "approvals.list",
    measured: 128,
    before: 143,
    after: 31,
    limit: 35,
    seed: async () => {
      const w = realWorld({ pullRequest });
      await seedApprovals(w);
      return { w, items: [{ project_ids: [PRJ], state: "waiting" }] };
    },
  },
];

const requestCost = async (w: World, operation: string, items: readonly object[]): Promise<Meter> => {
  const meter = meterOf(w.db);
  const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal: human(OWNER), items: [...items], requestId: "req-1", remainingMs: () => 10_000 }, w.deps);
  expect(result.kind === "items" && result.items.every((item) => item.ok && "items" in item && Array.isArray(item.items) && item.items.length > 0)).toBe(true);
  return meter;
};

describe("実際に近い量のデータでの、1 回の要求の読み取り単位（#2940）", () => {
  it.each(REAL)("$operation は、直す前の半分以下で、上限に収まる", async ({ operation, measured, before, after, limit, seed }) => {
    const { w, items } = await seed();
    const { units } = await requestCost(w, operation, items);
    expect(units).toBe(after);
    expect(before).toBeGreaterThanOrEqual(measured * 0.8);
    expect(before).toBeLessThanOrEqual(measured * 1.2);
    expect(units).toBeLessThanOrEqual(before / 2);
    expect(units).toBeLessThanOrEqual(limit);
  });

  it.each([
    ["止まったセッションの会話", { stoppedTalks: 300 }],
    ["行を消したセッションの会話", { deleted: 300 }],
  ])("動いているセッションの一覧の量は、%sが増えても変わらない", async (_name, more) => {
    const few = await requestCost(realWorld(), "local_sessions.list", [{ state: "active" }]);
    expect((await requestCost(realWorld(more), "local_sessions.list", [{ state: "active" }])).units).toBe(few.units);
  });

  // ハートビートの全体。セッションのコンテナの行（30 本）を、要求の中で 9 回読み直すのがほとんどを占める
  it("machine.heartbeats.create が読む量は、セッションのコンテナの行がほとんどを占める", async () => {
    const e = await harness.newEnv({ machine: busyMachine(harness.NOW) });
    seedSessions(e.table, { machine_id: MCH, now: harness.NOW, incarnation: harness.INCARNATION });
    const first = await harness.register(e);
    const live = Array.from({ length: RUNNING }, (_, n) => realSes(n));
    const sessions = live.map((container_id) => ({ container_id, session_id: "talk-0", name: "acme", role: "organizer", started_at: isoOf(harness.NOW - DAY) }));
    const containers = { state: "ready", sessions: live.map((session_id) => ({ session_id, state: "running" })) };
    const meter = meterOf(e.deps.db);
    const response = await harness.send(e, { token: first.token, nonce: first.nonce, body: harness.heartbeatBody({ sessions, containers }) });
    expect(response.statusCode).toBe(200);
    expect({ units: meter.units, containers: meter.kinds["local CONTAINER"]?.units }).toEqual({ units: 212.5, containers: 171 });
    expect(meter.units).toBeLessThanOrEqual(230);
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
