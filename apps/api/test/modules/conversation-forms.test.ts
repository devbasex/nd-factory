import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { LOCAL_STATUS_ROWS_MAX, type MachineRow, statusCodec } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { cond } from "@nd-factory/core/conditional-write";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { purgeConversation } from "../../src/modules/local/consultations.ts";
import { createLocalHandlers, localTargetOf } from "../../src/modules/local/index.ts";
import { joinConversations } from "./conversation-split.ts";
import { bodyOf, type Env, heartbeatBody, INCARNATION, storedMachine, MCH, newEnv, NOW, OWNER, register, send, serverNonceOf } from "./machine-harness.ts";

// 手元の会話の行の前の形（版 1）と新しい形（版 2）の読み書き（#3572。issues/3522/design.md の決定 3・4・8）

const FORMS = ["前の形", "新しい形"] as const;
type Form = (typeof FORMS)[number];
const DAY = 86_400_000;
const PK = `MACHINE#${MCH}`;
const FILE = "0123456789abcdef-0";
const LOG = new TextEncoder().encode("0123456789".repeat(1_000));
const TALK = { container_id: "dev-0", session_id: "talk-1", role: "organizer" };
const SUB_FILE = "fedcba9876543210-0";
const SUB = { ...TALK, agent_id: "agent1", parent_file_id: FILE, file_id: SUB_FILE };
const isoOf = (ms: number) => new Date(ms).toISOString();
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const chunk = (from: number, to: number, talk: object = TALK) => {
  const body = LOG.slice(from, to);
  return { file_id: FILE, ...talk, offset: from, length: body.length, sha256: sha(body), prev_tail_sha256: from === 0 ? "" : sha(LOG.slice(Math.max(0, from - 4096), from)), read_at: isoOf(NOW), body: Buffer.from(body).toString("base64") };
};
const beatOf = (over: Record<string, unknown> = {}) => ({ ...TALK, name: "acme", started_at: isoOf(NOW - DAY), ndf_version: "12.20.4", open_questions: [], state: { kind: "working", at: isoOf(NOW) }, ...over });
const statusItem = (session_id: string, container_id = "dev-0") => ({ container_id, session_id, status: { schema: 1, updated_at: isoOf(NOW) }, read_at: isoOf(NOW) });

/** online のマシンと、続けて要求を送る PC */
async function pc(machine: Partial<MachineRow> = {}, keepsWhole = false) {
  const e = await newEnv({ machine, keepsWhole });
  let { token, nonce } = await register(e);
  const post = async (path: string, body: object) => {
    const response = await send(e, { path: `/v1/machine/${path}`, body, token, nonce });
    nonce = serverNonceOf(response) || nonce;
    const replied = bodyOf(response);
    if (typeof replied["token"] === "string") token = replied["token"];
    return { status: response.statusCode, body: replied };
  };
  const beat = async (...sessions: object[]) => expect((await post("heartbeats/create", heartbeatBody({ sessions }))).status).toBe(200);
  const chunks = async (...items: object[]) => {
    const { status, body } = await post("local_messages/create", { chunks: items });
    expect(status).toBe(200);
    return body["results"];
  };
  return { e, post, beat, chunks };
}

const talkRow = (e: Env, suffix = "") => e.table.row("local", { pk: PK, sk: `SESSION#dev-0#talk-1${suffix}` });
const positionRow = (e: Env, suffix = "") => e.table.row("local", { pk: PK, sk: `FILES#dev-0#talk-1${suffix}` });
const positionRows = (e: Env) => e.table.rows("local").filter((row) => String(row["sk"]).startsWith("FILES#"));
const statusRows = (e: Env) => e.table.rows("local").filter((row) => String(row["sk"]).startsWith("STATUS#")).map((row) => String(row["session_id"]));

/** 本文を 1 つ受けて、名前と状態の届いた会話を form で置いた PC */
async function talking(form: Form) {
  const held = await pc();
  await held.chunks(chunk(0, 5_000));
  await held.beat(beatOf());
  if (form === "前の形") joinConversations(held.e.table);
  return held;
}

const ME: Principal = { kind: "human", userId: OWNER, cognitoSub: "acme-sub", sessionId: "acme-jti-1", boundAuthTime: isoOf(NOW), authTime: 1 };
async function read(e: Env, operation: string, item: object): Promise<Record<string, unknown>[]> {
  const deps = {
    operations: OPERATIONS,
    handlers: createLocalHandlers({}),
    scope: { seatsOf: async () => [], projectsOfTeams: async () => [], projectOfTarget: async (op) => localTargetOf(op), laneOf: async () => [], transferTargetOf: async () => null, isHumanOnlyItem: async () => false, isMissionClosedItem: async () => true },
    auth: {} as DispatchDeps["auth"],
    db: e.userDb,
    clock: e.deps.clock,
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}),
  } satisfies DispatchDeps;
  const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal: ME, items: [item], requestId: "req-1", remainingMs: () => 10_000 }, deps);
  const first = (result.kind === "items" ? result.items[0] : result) as unknown as Record<string, unknown>;
  expect(first["ok"]).toBe(true);
  return first["items"] as Record<string, unknown>[];
}

describe("前の形で保存済みの会話を移す", () => {
  const FORMED = (e: Env) => {
    const row = talkRow(e) ?? {};
    return [row["schema_version"], ["files", "next_seq"].filter((column) => column in row), positionRows(e).length];
  };

  it.each([
    ["ハートビート", async ({ beat }: Awaited<ReturnType<typeof talking>>) => beat(beatOf({ name: "renamed" })), chunk(0, 5_000)],
    ["本文", async ({ chunks }: Awaited<ReturnType<typeof talking>>) => expect(await chunks(chunk(5_000, 6_000))).toEqual([{ result: "stored", next_offset: 6_000 }]), chunk(5_000, 6_000)],
  ])("次に%sで書くときに、会話の行と送り済みの位置の行を 1 回の確定で移す", async (_name, write, last) => {
    const held = await talking("前の形");
    const { e, chunks } = held;
    expect(FORMED(e)).toEqual([1, ["files", "next_seq"], 0]);
    const sent = e.table.transactions.length;
    await write(held);
    const moving = e.table.transactions.slice(sent).find((items) => items.some(({ key }) => key.sk?.startsWith("FILES#")));
    expect(moving?.map(({ key }) => key.sk)).toEqual(["SESSION#dev-0#talk-1", "FILES#dev-0#talk-1"]);
    expect(FORMED(e)).toEqual([2, [], 1]);
    // 位置を引き継ぐので、受けた本文の送り直しを 2 回保存しない
    expect(await chunks(last)).toEqual([{ result: "duplicate", next_offset: last.offset + last.length }]);
  });

  it("書くことの無いハートビートでは移さない", async () => {
    const { e, beat } = await talking("前の形");
    await beat(beatOf());
    expect(FORMED(e)).toEqual([1, ["files", "next_seq"], 0]);
  });

  it.each([
    ["ハートビート", "heartbeats/create", heartbeatBody({ sessions: [beatOf({ name: "renamed" })] })],
    ["本文", "local_messages/create", { chunks: [chunk(5_000, 6_000)] }],
  ])("%sで移す書き込みが確定しなければ前の形のまま残り、次の書き込みで移る", async (_name, path, body) => {
    const { e, post } = await talking("前の形");
    const rowsOf = () => e.table.rows("local").filter((row) => row["pk"] === PK);
    const before = rowsOf();
    const { db } = e.deps;
    const { transactWrite } = db;
    Object.assign(db, { transactWrite: async (items: Parameters<typeof transactWrite>[0]) => transactWrite(items.map((item) => (item.key.sk?.startsWith("FILES#") === true ? { ...item, condition: cond.exists("pk") } : item))) });
    expect((await post(path, body)).status).not.toBe(200);
    expect(rowsOf()).toEqual(before);
    Object.assign(db, { transactWrite });
    expect((await post(path, body)).status).toBe(200);
    expect(FORMED(e)).toEqual([2, [], 1]);
  });

  it("前の形の会話が上限の 50 本あるハートビートでも、すべて移して受ける", async () => {
    const { e, beat } = await pc();
    const talks = (name: string) => Array.from({ length: 50 }, (_, n) => beatOf({ session_id: `talk-${n}`, name }));
    await beat(...talks("acme"));
    joinConversations(e.table);
    await beat(...talks("renamed"));
    const rows = e.table.rows("local").filter((row) => String(row["sk"]).startsWith("SESSION#"));
    expect(rows.filter((row) => row["schema_version"] === 2 && row["name"] === "renamed")).toHaveLength(50);
    expect(positionRows(e)).toHaveLength(50);
  });
});

describe("新しい形で書く", () => {
  it("新しい形の会話は、続けて本文を受けても新しい形のままで、位置と連番を送り済みの位置の行だけで進める", async () => {
    const { e, chunks } = await talking("新しい形");
    e.clock.ms = NOW + 1_000;
    expect(await chunks(chunk(5_000, 6_000))).toEqual([{ result: "stored", next_offset: 6_000 }]);
    const row = talkRow(e) ?? {};
    expect(row).toMatchObject({ schema_version: 2, name: "acme", last_chunk_at: isoOf(NOW + 1_000) });
    expect(["files", "next_seq"].filter((column) => column in row)).toEqual([]);
    expect(positionRow(e)).toMatchObject({ files: { [FILE]: { next_offset: 6_000 } }, next_seq: NOW + 1_001, expire_at: row["expire_at"] });
  });

  it("新しく始まった会話は、ハートビートで作っても本文で作っても、作った時から新しい形で、本文を受けた会話だけに送り済みの位置の行ができる", async () => {
    const { e, beat, chunks } = await pc();
    await beat(beatOf({ session_id: "by-beat" }));
    await chunks(chunk(0, 100), chunk(0, 100, SUB));
    const made = e.table.rows("local").filter((row) => row["started_at"] !== undefined && String(row["sk"]).startsWith("SESSION#"));
    expect(Object.fromEntries(made.map((row) => [row["sk"], row["schema_version"]]))).toEqual({ "SESSION#dev-0#by-beat": 2, "SESSION#dev-0#talk-1": 2, "SESSION#dev-0#talk-1#SUB#agent1": 2 });
    expect(made.filter((row) => "files" in row || "next_seq" in row)).toEqual([]);
    expect(positionRows(e).map((row) => row["sk"]).sort()).toEqual(["FILES#dev-0#talk-1", "FILES#dev-0#talk-1#SUB#agent1"]);
    expect(await chunks(chunk(0, 100, { ...TALK, session_id: "by-beat" }))).toEqual([{ result: "stored", next_offset: 100 }]);
  });
});

describe.each(FORMS)("%s の会話", (form) => {
  it("同じ本文の送り直しは duplicate、飛んだ位置は offset_gap、違う会話ログは log_changed にし、本文を 2 回保存しない", async () => {
    const { e, chunks } = await talking(form);
    expect(await chunks(chunk(0, 5_000))).toEqual([{ result: "duplicate", next_offset: 5_000 }]);
    expect(await chunks(chunk(7_000, 8_000))).toEqual([{ result: "offset_gap", expected_offset: 5_000 }]);
    expect(await chunks({ ...chunk(5_000, 6_000), prev_tail_sha256: "e".repeat(64) })).toEqual([{ result: "log_changed", expected_offset: 5_000 }]);
    expect(e.table.rows("local").filter((row) => String(row["sk"]).includes("#CHUNK#"))).toHaveLength(1);
  });

  it("本体とサブエージェントの会話ログの位置を分けて進める", async () => {
    const { e, chunks } = await talking("新しい形");
    await chunks(chunk(0, 100, SUB));
    if (form === "前の形") joinConversations(e.table);
    expect(await chunks(chunk(5_000, 6_000), chunk(100, 200, SUB))).toEqual([{ result: "stored", next_offset: 6_000 }, { result: "stored", next_offset: 200 }]);
    expect([positionRow(e), positionRow(e, "#SUB#agent1")]).toMatchObject([{ files: { [FILE]: { next_offset: 6_000 } } }, { files: { [SUB_FILE]: { next_offset: 200 } } }]);
  });

  it("期限を過ぎた会話は、ハートビートの後に位置を空から始め、連番を戻さない", async () => {
    const { e, beat, chunks } = await talking(form);
    e.clock.ms = NOW + 31 * DAY;
    const again = beatOf({ state: { kind: "working", at: isoOf(e.clock.ms) } });
    await beat(again);
    expect(Number(talkRow(e)?.["expire_at"]) * 1000).toBeGreaterThan(e.clock.ms);
    expect(await chunks(chunk(0, 300))).toEqual([{ result: "stored", next_offset: 300 }]);
    expect(positionRow(e)?.["next_seq"]).toBe(e.clock.ms + 1);
    expect(talkRow(e)?.["schema_version"]).toBe(2);
  });

  it("確かめた時刻だけが進んだハートビートでは、保存した時刻から 60 秒たつまで会話の行を書かない", async () => {
    const { e, beat } = await talking(form);
    // 変化の印の行は、ハートビートのたびに時刻を進める（change-marks.test.ts）
    const written = () => e.table.rows("local").filter((row) => row["pk"] === PK && row["sk"] !== "MARK");
    const before = written();
    const beatAt = async (ms: number) => {
      e.clock.ms = NOW + ms;
      await beat(beatOf({ state: { kind: "working", at: isoOf(NOW + ms) } }));
    };
    await beatAt(30_000);
    await beatAt(59_999);
    expect(written()).toEqual(before);
    await beatAt(60_000);
    expect(talkRow(e)).toMatchObject({ state: { kind: "working", at: isoOf(NOW + 60_000) } });
    await beatAt(90_000);
    expect(talkRow(e)).toMatchObject({ state: { at: isoOf(NOW + 60_000) } });
  });

  const AT = isoOf(NOW + 1_000);
  const QUESTION = `${"0123456789abcdef".repeat(2)}-${NOW}`;
  it.each([
    ["名前", { name: "renamed" }, { name: "renamed" }],
    ["状態", { state: { kind: "waiting", at: AT } }, { state: { kind: "waiting", at: AT } }],
    ["端末の答え待ち", { state: { kind: "working", at: AT, terminal_waiting: true } }, { state: { terminal_waiting: true } }],
    ["開いている問い", { open_questions: [QUESTION] }, { open_questions: [QUESTION] }],
    ["NDF のバージョン", { ndf_version: "12.21.0" }, { ndf_version: "12.21.0" }],
    ["役", { role: "conductor" }, { role: "conductor" }],
    ["コンテナの名前", { container_name: "acme-dev" }, { container_name: "acme-dev" }],
    ["前の会話", { continues: "talk-0" }, { continues: "talk-0" }],
    ["始まった時刻", { started_at: AT }, { started_at: AT }],
  ])("%s が変わったハートビートでは、60 秒を待たずに会話の行へ保存し、送り済みの位置は変えない", async (_name, over, saved) => {
    const { e, beat } = await talking(form);
    const heldOf = () => {
      const { files, next_seq } = positionRow(e) ?? talkRow(e) ?? {};
      return { files, next_seq };
    };
    const position = heldOf();
    e.clock.ms = NOW + 1_000;
    await beat(beatOf({ state: { kind: "working", at: AT }, ...over }));
    expect(talkRow(e)).toMatchObject(saved);
    expect(heldOf()).toEqual(position);
  });

  it.each(["state", "ndf_version"])("%s を載せなくなったハートビートでは、すぐに前の値を消す", async (column) => {
    const { e, beat } = await talking(form);
    await beat(beatOf({ [column]: undefined }));
    expect(talkRow(e)).not.toHaveProperty(column);
  });
});

describe("新しい形の会話だけの守り", () => {
  it("状態だけが変わったハートビートは、送り済みの位置の行を書き込みに含めない", async () => {
    const { e, beat } = await talking("新しい形");
    const sent = e.table.transactions.length;
    await beat(beatOf({ state: { kind: "waiting", at: isoOf(NOW + 1) } }));
    const keys = e.table.transactions.slice(sent).flat().map(({ key }) => String(key.sk));
    expect(keys).toContain("SESSION#dev-0#talk-1");
    expect(keys.filter((sk) => sk.startsWith("FILES#"))).toEqual([]);
  });

  it("読んだ後に会話が進んでいれば、古い位置で上書きしない", async () => {
    const { e, post } = await talking("新しい形");
    const { get } = e.userDb;
    Object.assign(e.userDb, {
      get: async (...args: Parameters<typeof get>) => {
        const row = await get(...args);
        if (args[1].sk === "FILES#dev-0#talk-1") e.table.seed("local", { ...talkRow(e), version: 100 });
        return row;
      },
    });
    const before = positionRow(e);
    expect((await post("local_messages/create", { chunks: [chunk(5_000, 6_000)] })).status).not.toBe(200);
    expect(positionRow(e)).toEqual(before);
  });

  it("送り済みの位置の行を読めなければ、まだ受けていないとみなして保存しない", async () => {
    const { e, post } = await talking("新しい形");
    e.table.seed("local", { ...positionRow(e), schema_version: 9 });
    const before = e.table.rows("local").filter((row) => String(row["sk"]).includes("#CHUNK#")).length;
    expect((await post("local_messages/create", { chunks: [chunk(0, 5_000)] })).status).toBeGreaterThanOrEqual(500);
    expect(e.table.rows("local").filter((row) => String(row["sk"]).includes("#CHUNK#"))).toHaveLength(before);
  });

  it("相談の会話を消すと、送り済みの位置の行も消える", async () => {
    const { e } = await talking("新しい形");
    await purgeConversation(e.userDb, MCH, "dev-0");
    // 残るのは PC の変化の印と、使える機能を知らせない nd ランタイムの控えを持つ見張りの行だけ
    expect(e.table.rows("local").filter((row) => row["pk"] === PK).map((row) => row["sk"])).toEqual(["MARK", "FRONTCHECK"]);
  });
});

describe("一覧と本文", () => {
  const STATES = [
    ["前の形", () => true],
    ["混ざった状態", (sk: string) => sk.includes("talk-1")],
  ] as const;

  it.each(STATES)("%s でも、会話・セッションの一覧と会話の本文が新しい形と同じ内容で読める", async (_name, isJoined) => {
    const { e, post, beat, chunks } = await pc({ sessions_listed: true });
    await chunks(chunk(0, 5_000), chunk(0, 100, SUB), chunk(0, 200, { ...TALK, session_id: "talk-2" }));
    await post("heartbeats/create", heartbeatBody({ sessions: [beatOf()], collector: "running", places: [{ container_id: "dev-0", container_name: "acme-dev", state: "running", last_seen_at: isoOf(NOW) }], statuses: [statusItem("talk-1")] }));
    await beat(beatOf({ session_id: "talk-3", container_id: "dev-3", state: { kind: "ended", at: isoOf(NOW) } }));
    const pointed = { machine_id: MCH, container_id: "dev-0", session_id: "talk-1" };
    const reads: [string, object][] = [
      ["local_sessions.list", {}],
      ["local_sessions.list", { state: "active" }],
      ["local_sessions.list", { state: "ended" }],
      ["local_sessions.list", pointed],
      ["local_messages.list", pointed],
      ["local_messages.list", { ...pointed, agent_id: "agent1" }],
      ["local_messages.list", { ...pointed, session_id: "talk-2" }],
    ];
    const answers = async () => {
      const out = [];
      for (const [operation, item] of reads) out.push(await read(e, operation, item));
      return out;
    };
    const before = await answers();
    expect(before.map((items) => items.length)).toEqual([3, 2, 1, 2, 1, 1, 1]);
    const held = positionRows(e).length;
    joinConversations(e.table, isJoined);
    expect(positionRows(e).length).toBeLessThan(held);
    expect(await answers()).toEqual(before);
  });

  it("status_keys を持たない新しい形のマシンでも、状態の届いた置き場の会話だけを動いているとみなす", async () => {
    const { e, post, beat } = await pc({}, true);
    await beat(...["dev-1", "zdev-1", "dev-2"].map((container_id) => beatOf({ container_id })));
    await post("heartbeats/create", heartbeatBody({ statuses: [statusItem("talk-1", "dev-1"), statusItem("talk-1", "zdev-1")] }));
    const active = async () => (await read(e, "local_sessions.list", { state: "active" })).map((row) => row["container_id"]).sort();
    expect(await active()).toEqual(["dev-1", "zdev-1"]);
    expect(storedMachine(e)).not.toHaveProperty("status_keys");
  });
});

describe("status_keys を持たない新しい形のマシンの、状態の行の数", () => {
  /** 状態の行を count 件置き、送った要求の間に状態の行を数えた回数を返す PC */
  async function counted(count: number) {
    const held = await pc();
    const { e } = held;
    for (let n = 0; n < count; n += 1) {
      e.table.seed("local", writeRow(statusCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id: MCH as MachineRow["machine_id"], container_id: "dev-0", session_id: `w-${n}`, status: { schema: 1 } as never, received_at: isoOf(NOW - DAY - n * 1_000), expire_at: Math.floor((NOW + DAY) / 1000) }));
    }
    const counts = { reads: 0 };
    const { query } = e.userDb;
    Object.assign(e.userDb, {
      query: (...args: Parameters<typeof query>) => {
        if (args[1].sort?.op === "begins_with" && args[1].sort.value === "STATUS#") counts.reads += 1;
        return query(...args);
      },
    });
    return { ...held, counts };
  }
  const oldest = `w-${LOCAL_STATUS_ROWS_MAX - 1}`;

  it.each([
    ["heartbeats/create", (statuses: object[]) => heartbeatBody({ statuses })],
    ["local_messages/create", (statuses: object[]) => ({ chunks: [chunk(0, 100)], statuses })],
  ])("%s で新しい会話の状態を書いて 256 行を超えるときは、最も古い状態の行を消し、マシンの行に status_keys を作らない", async (path, bodyWith) => {
    const { e, post, counts } = await counted(LOCAL_STATUS_ROWS_MAX);
    expect((await post(path, bodyWith([statusItem("new-1")]))).status).toBe(200);
    const left = statusRows(e);
    expect([left.length, left.includes("new-1"), left.includes(oldest)]).toEqual([LOCAL_STATUS_ROWS_MAX, true, false]);
    expect(counts.reads).toBe(1);
    expect(storedMachine(e)).not.toHaveProperty("status_keys");
  });

  it("256 行にちょうど収まる新しい状態では、どの行も消さない", async () => {
    const { e, post } = await counted(LOCAL_STATUS_ROWS_MAX - 1);
    expect((await post("heartbeats/create", heartbeatBody({ statuses: [statusItem("new-1")] }))).status).toBe(200);
    expect(statusRows(e)).toHaveLength(LOCAL_STATUS_ROWS_MAX);
  });

  it("もう状態の行がある会話の状態を書くときは、状態の行を数える読み取りをせず、どの行も消さない", async () => {
    const { e, post, counts } = await counted(LOCAL_STATUS_ROWS_MAX);
    expect((await post("heartbeats/create", heartbeatBody({ statuses: [statusItem(oldest), statusItem("w-0")] }))).status).toBe(200);
    expect(counts.reads).toBe(0);
    expect(statusRows(e)).toHaveLength(LOCAL_STATUS_ROWS_MAX);
    expect(e.table.row("local", { pk: PK, sk: `STATUS#dev-0#${oldest}` })).toMatchObject({ received_at: isoOf(NOW) });
  });
});
