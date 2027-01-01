import type { HeartbeatRequest, HeartbeatSession } from "@nd-factory/contracts/machine-endpoint";
import { localSessionCodec, type LocalSessionRow, sessionCommandsKey, statusCodec } from "@nd-factory/contracts/rows/local";
import { DIAGNOSIS_LOG_FIELDS as F } from "@nd-factory/contracts/server-diagnosis";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { sessionRevocationCodec } from "@nd-factory/contracts/rows/users";
import type { SessionCommands } from "@nd-factory/contracts/session-commands";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import { describe, expect, it } from "vitest";
import { dispatch } from "@nd-factory/core/dispatch";
import { purgeConversation } from "../../src/modules/local/consultations.ts";
import { buildSessionWrites } from "../../src/modules/local/rows.ts";
import * as harness from "./machine-harness.ts";
import { busyMachine, DAY, isoOf, loginOf, type Meter, meterOf, PROJECT_IDS, pullRequest, realWorld, RUNNING, seedApprovals, seedInputs, seedQueues, seedSessions, sesOf as realSes } from "./read-units-harness.ts";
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
const beat = async (w: World, sessions: HeartbeatSession[], session_skills_remaining?: HeartbeatRequest["session_skills_remaining"]): Promise<readonly TransactItem[]> => {
  const writes = await buildSessionWrites(w.db, MCH, { sessions, ...(session_skills_remaining === undefined ? {} : { session_skills_remaining }) }, w.now.ms, () => 30 * 86_400);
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

// 1 回の要求を、認証（人のログイン）から数える。検証環境のログの read_units と同じ範囲にする
// isEmpty は、返す行が無いのがふつうの読み出し
const requestCost = async (w: World, operation: string, items: readonly object[], isEmpty = false): Promise<Meter> => {
  // 数え終わったら外す。外さないと、同じ世界で次に数えるときに二重に読む
  const plain = { ...w.db };
  const meter = meterOf(w.db);
  const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: "header.claims.signature", items: [...items], requestId: "req-1", remainingMs: () => 10_000 }, { ...w.deps, auth: loginOf(w) });
  Object.assign(w.db, plain);
  expect(result.kind === "items" && result.items.every((item) => item.ok) && (isEmpty || result.items.some((item) => "items" in item && Array.isArray(item.items) && item.items.length > 0))).toBe(true);
  return meter;
};

type Asked = { readonly w: World; readonly operation: string; readonly items: readonly object[]; readonly requests?: number; readonly isEmpty?: boolean };
// 要求の数で重みを付けた、1 回あたりの読み取り単位
const averageOf = async (asked: readonly Asked[]): Promise<number> => {
  let [units, requests] = [0, 0];
  for (const { w, operation, items, requests: count = 1, isEmpty } of asked) {
    units += (await requestCost(w, operation, items, isEmpty)).units * count;
    requests += count;
  }
  return units / requests;
};

const placeOf = (n: number) => ({ machine_id: MCH, session_id: realSes(n) });

// 2026-12-28 の 1 日の、local_sessions.list の読み方ごとの要求の数。この日のログに読み方は無いので、一緒に読む操作の数から分けた。
// 動いている会話は session_containers.list と同じ数、止まった会話は machines.list より多い分、残りが 1 つの会話
const ACTIVE_REQUESTS = 31_571;
const ENDED_REQUESTS = 1_679;
const POINTED_REQUESTS = 81_914 - ACTIVE_REQUESTS - ENDED_REQUESTS;
// 止まった会話を読み直す間隔を 1 分から 10 分にした（apps/web の PAST_POLL_MS）
const ENDED_REQUESTS_NOW = ENDED_REQUESTS / 10;
// 行を消したセッションの数。止まった会話の 1 回が、同じ日の値から逆算した約 9,700 単位の前後 2 割に入るように置いた
const MANY_DELETED = 2_800;

const sessionReads = (ended: number) => {
  const w = realWorld({ deleted: MANY_DELETED });
  const read = (item: object, requests: number): Asked => ({ w, operation: "local_sessions.list", items: [item], requests });
  return [read({ state: "active" }, ACTIVE_REQUESTS), read({ machine_id: MCH, container_id: realSes(0), session_id: "talk-0" }, POINTED_REQUESTS), read({ state: "ended" }, ended)];
};

// 検証環境で 2026-12-28 に測った 1 回あたりの値・直す前のコード（b59ca17397）をこのデータで数えた値・今の値・目標（#3324）。
// 行に大きい列を足すか、読む行を増やすと落ちる。今の値を変えたら、cost.md の見込みの表も置き直す
type Real = { readonly operation: string; readonly measured: number; readonly before: number; readonly after: number; readonly goal: number; readonly seed: () => Promise<readonly Asked[]> };
const REAL: readonly Real[] = [
  { operation: "local_sessions.list", measured: 249, before: 226.3, after: 46.9, goal: 82.5, seed: async () => sessionReads(ENDED_REQUESTS_NOW) },
  {
    operation: "session_messages.list",
    measured: 63,
    before: 53.5,
    after: 38.5,
    goal: 47,
    seed: async () => {
      const w = realWorld();
      seedInputs(w, 100);
      return [{ w, operation: "session_messages.list", items: [placeOf(0)] }];
    },
  },
  {
    operation: "session_queues.list",
    measured: 66,
    before: 64,
    after: 52,
    goal: 58,
    seed: async () => {
      const w = realWorld();
      seedInputs(w, 50);
      return [{ w, operation: "session_queues.list", items: seedQueues(w, 1) }];
    },
  },
  {
    operation: "approvals.list",
    measured: 159,
    before: 138.5,
    after: 32.5,
    goal: 64,
    seed: async () => {
      const w = realWorld({ pullRequest });
      await seedApprovals(w);
      // フロントは、見えるプロジェクトごとに 1 つの要素を送る
      return [{ w, operation: "approvals.list", items: PROJECT_IDS.map((id) => ({ project_ids: [id], state: "waiting" })) }];
    },
  },
];

// 動いているセッション 1 本ごとの、終わった会話の数。直す前のコードで数えた値が、実測の 1 回 513 単位の前後 2 割に入るように置いた
const ENDED_TALKS = 27;

// 検証環境で 2026-12-29T17:30Z から 1 時間に測った 1 回あたりの値・直す前のコード（0a2c99c5a8）をこのデータで数えた値・今の値・上限（#2950）。
// 今の値を変えたら、cost.md の見込みの表も置き直す
const REST: readonly Real[] = [
  { operation: "local_sessions.list", measured: 512.9, before: 501.5, after: 51.5, goal: 60, seed: async () => [{ w: realWorld({ endedTalks: ENDED_TALKS }), operation: "local_sessions.list", items: [{ state: "active" }] }] },
  {
    operation: "session_messages.list",
    measured: 65.3,
    before: 62,
    after: 39,
    goal: 45,
    seed: async () => {
      const w = realWorld();
      seedInputs(w, 100, 22);
      return [{ w, operation: "session_messages.list", items: [placeOf(0)] }];
    },
  },
  { operation: "session_containers.list", measured: 37.1, before: 44, after: 35.5, goal: 40, seed: async () => [{ w: realWorld(), operation: "session_containers.list", items: [{}] }] },
  { operation: "machines.list", measured: 16.5, before: 19, after: 18, goal: 20, seed: async () => [{ w: realWorld(), operation: "machines.list", items: [{}] }] },
  { operation: "local_messages.list", measured: 13.3, before: 14, after: 14, goal: 15, seed: async () => [{ w: realWorld(), operation: "local_messages.list", items: [{ machine_id: MCH, container_id: realSes(0), session_id: "talk-0" }], isEmpty: true }] },
  { operation: "browser_connections.list", measured: 13.5, before: 14, after: 9, goal: 11, seed: async () => [{ w: realWorld(), operation: "browser_connections.list", items: [placeOf(0)], isEmpty: true }] },
];

describe("実際に近い量のデータでの、1 回の要求の読み取り単位（#2940・#3324）", () => {
  it.each([...REAL, ...REST])("$operation（実測 $measured）は、検証環境の実測に近いデータで目標に収まる", async ({ measured, before, after, goal, seed }) => {
    const units = await averageOf(await seed());
    expect(units).toBeCloseTo(after, 1);
    expect(before).toBeGreaterThanOrEqual(measured * 0.8);
    expect(before).toBeLessThanOrEqual(measured * 1.2);
    expect(units).toBeLessThanOrEqual(goal);
    // 30 日分の会話を置くので、ほかのテストと並ぶと既定の 5 秒に届きうる
  }, 30_000);

  it("承認の一覧の要求は、要素の数によらず、席とプロジェクトの行を 1 度だけ読む", async () => {
    const scopeRowsOf = async (ids: readonly string[]) => {
      const w = realWorld({ pullRequest });
      await seedApprovals(w);
      const { kinds } = await requestCost(w, "approvals.list", ids.map((id) => ({ project_ids: [id], state: "waiting" })));
      return [kinds["teams SEAT"]?.rows, kinds["projects PROJECT"]?.rows];
    };
    expect(await scopeRowsOf(PROJECT_IDS)).toEqual(await scopeRowsOf(PROJECT_IDS.slice(0, 1)));
  });

  it("承認の一覧の要求は、待っている依頼の数によらず、待ちの印を PC ごとに、リポジトリをプロジェクトごとに 1 度だけ読む", async () => {
    const w = realWorld({ pullRequest });
    await seedApprovals(w);
    const { kinds } = await requestCost(w, "approvals.list", PROJECT_IDS.map((id) => ({ project_ids: [id], state: "waiting" })));
    const registered = w.table.rows("projects").filter((row) => row["pk"] === `PROJECT#${PRJ}` && String(row["sk"]).startsWith("REPO#"));
    expect([kinds["decisions OPEN"]?.rows, kinds["projects REPO"]?.rows]).toEqual([12, registered.length]);
  });

  // 直す前は、対応の行と取り消しの行を別々に読む 2 単位だった
  it.each([1, 10])("人のログインの認証は、サインアウトの印が %i 個あっても 1 単位で済む", async (signouts) => {
    const w = realWorld();
    for (let n = 0; n < signouts; n += 1) w.table.seed("users", writeRow(sessionRevocationCodec, { schema_version: 1, incarnation: INC, cognito_sub: `sub-${OWNER}`, session_id: uuid(n), revoked_at: AT, expire_at: Math.floor((w.now.ms + 30 * DAY) / 1000) }));
    const { kinds } = await requestCost(w, "machines.list", [{}]);
    expect(Object.entries(kinds).filter(([kind]) => kind.startsWith("users "))).toEqual([["users -", expect.objectContaining({ units: 1 })]]);
  });

  it.each([
    ["止まったセッションの会話", { stoppedTalks: 300 }],
    ["行を消したセッションの会話", { deleted: 300 }],
  ])("動いているセッションの一覧の量は、%sが増えても変わらない", async (_name, more) => {
    const few = await requestCost(realWorld(), "local_sessions.list", [{ state: "active" }]);
    expect((await requestCost(realWorld(more), "local_sessions.list", [{ state: "active" }])).units).toBe(few.units);
  });

  // ハートビートの全体。実測は 2026-12-29T17:30Z から 1 時間の 328 単位、直す前のコードをこのデータで数えると 270.5 単位（#2950）。
  // セッションのコンテナの行（30 本）は、1 回の中で初めの 1 度だけ読む。段ごとに読んでいたときは 191.5 単位（#3578）
  const beatMeter = async (endedTalks: number) => {
    const e = await harness.newEnv({ machine: { ...busyMachine(harness.NOW), sessions_listed: true } });
    seedSessions(e.table, { machine_id: MCH, now: harness.NOW, incarnation: harness.INCARNATION }, 22, endedTalks);
    seedInputs(e, 110);
    const first = await harness.register(e);
    const live = Array.from({ length: RUNNING }, (_, n) => realSes(n));
    const sessions = live.map((container_id) => ({ container_id, session_id: "talk-0", name: "acme", role: "organizer", started_at: isoOf(harness.NOW - DAY) }));
    const containers = { state: "ready", sessions: live.map((session_id) => ({ session_id, state: "running" })) };
    const meter = meterOf(e.deps.db);
    const response = await harness.send(e, { token: first.token, nonce: first.nonce, body: harness.heartbeatBody({ sessions, containers }) });
    expect(response.statusCode).toBe(200);
    return meter;
  };

  it("machine.heartbeats.create は、検証環境の実測に近いデータで上限に収まり、終わった会話の数によらない", async () => {
    const [measured, before] = [328, 270.5];
    expect(before).toBeGreaterThanOrEqual(measured * 0.8);
    const meter = await beatMeter(0);
    expect({ units: meter.units, containers: meter.kinds["local CONTAINER"]?.units }).toEqual({ units: 116.5, containers: 19 });
    expect(meter.units).toBeLessThanOrEqual(125);
    expect((await beatMeter(ENDED_TALKS)).units).toBe(meter.units);
  });

  it("一覧の索引に載せる前のマシンでも、動いているセッションの一覧は同じ答えを返す", async () => {
    const answer = (listed: boolean) => realWorld({ endedTalks: 3, listed }).read(human(OWNER), "local_sessions.list", { state: "active" });
    const listed = await answer(true);
    expect(listed.items.length).toBe(RUNNING * 5);
    expect(await answer(false)).toEqual(listed);
    // 置き場ごとに新しく始まった 2 本より前の、終わった会話には、状態を付けない
    expect(listed.items.filter((row) => row["status"] === null).map((row) => row["session_id"]).sort()).toEqual(Array.from({ length: RUNNING }, () => ["ended-0", "ended-1", "ended-2"]).flat().sort());
  });

  it("前からある会話の行は、ハートビートのたびに 100 本ずつ一覧の索引に載り、載せ終えた回にマシンの行へ印が付く", async () => {
    const e = await harness.newEnv({ machine: busyMachine(harness.NOW) });
    seedSessions(e.table, { machine_id: MCH, now: harness.NOW, incarnation: harness.INCARNATION }, 22, 15);
    for (const { listed_container_id: _listed, ...row } of e.table.rows("local").filter((row) => row["listed_container_id"] !== undefined)) e.table.seed("local", row as never);
    const progress = () => {
      const rows = e.table.rows("local");
      const bodies = rows.filter((row) => String(row["sk"]).startsWith("SESSION#") && row["agent_id"] === undefined);
      return { left: bodies.filter((row) => row["listed_container_id"] !== row["container_id"]).length, isListed: rows.some((row) => row["sessions_listed"] === true) };
    };
    const subagents = () => e.table.rows("local").filter((row) => row["agent_id"] !== undefined && row["listed_container_id"] !== undefined).length;
    expect(progress()).toEqual({ left: 254, isListed: false });
    let { token, nonce } = await harness.register(e);
    const seen = [progress()];
    for (let n = 0; n < 2; n += 1) {
      const response = await harness.send(e, { token, nonce, body: harness.heartbeatBody({}) });
      expect(response.statusCode).toBe(200);
      [token, nonce] = [String(harness.bodyOf(response)["token"] ?? token), harness.serverNonceOf(response) || nonce];
      seen.push(progress());
    }
    expect(seen).toEqual([{ left: 154, isListed: false }, { left: 54, isListed: false }, { left: 0, isListed: true }]);
    // サブエージェントの会話は載せない
    expect(subagents()).toBe(0);
  });
});

describe("要求の終わりの行に残す、local_sessions.list の読み方（#3324）", () => {
  it.each([
    ["動いている会話", { state: "active" }, "active"],
    ["終わった会話", { state: "ended" }, "ended"],
    ["1 つの会話", { machine_id: MCH, ...conversationOf(0) }, "conversation"],
    ["どちらも指さない読み方", {}, "all"],
  ])("%sを、決まった語だけで残し、会話の ID も中身も残さない", async (_name, item, reading) => {
    const lines: string[] = [];
    const w = world({ logSink: (line) => lines.push(line) });
    await dispatch({ endpoint: "user", channel: "screen", operation: "local_sessions.list", token: null, principal: human(OWNER), items: [item], requestId: "req-1", remainingMs: () => 10_000 }, w.deps);
    const last = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
    expect(last).toMatchObject({ [F.operation]: "local_sessions.list", [F.reading]: reading, [F.readUnits]: expect.any(Number) });
    for (const id of [MCH, sesOf(0), "organizer-1"]) expect(lines.join("\n")).not.toContain(id);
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

  it("Skill の残りの数を命令と一緒に残して返し、数の無い命令が届けば消す（#4025）", async () => {
    const w = seeded(2);
    const remaining = async () => (await w.read(human(OWNER), "local_sessions.list", { machine_id: MCH, ...conversationOf(0) })).items[0]?.["skills_remaining"];
    await beat(w, [beatOf(0, { commands: COMMANDS })], [{ ...conversationOf(0), count: 7 }]);
    await beat(w, [beatOf(0)]);
    expect([await pointed(w), await remaining()]).toEqual([COMMANDS, 7]);
    await beat(w, [beatOf(0, { commands: COMMANDS })]);
    expect([await pointed(w), await remaining()]).toEqual([COMMANDS, undefined]);
  });

  it("会話を消すと、使える命令の行も消える", async () => {
    const w = await moved(2);
    await purgeConversation(w.db, MCH, sesOf(0));
    expect(commandsRow(w)).toBeUndefined();
  });
});
