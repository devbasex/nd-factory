import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { chunkCodec, connectionCodec, localSessionCodec, machineCodec, readMarkCodec, statusCodec, type ChunkRow, type LocalSessionRow, type MachineRow } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import type { Db, KeyCondition } from "@nd-factory/core/db";
import { dispatch, type DispatchDeps, type DispatchResult, type OperationCall } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { createLocalHandlers, localTargetOf } from "../../src/modules/local/index.ts";
import { storedBytesIn30Days } from "../../src/modules/local/quota.ts";
import { readSession, readSessions, readStatuses, readSubagentSessions, requestIntervalOf } from "../../src/modules/local/rows.ts";
import { touchReadMark } from "../../src/modules/local/reads.ts";
import { localReadAllowed } from "../../src/modules/local/visibility.ts";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { fakeConnections } from "./machine-harness.ts";

// 手元の会話を読める主体の判定（I30）と、保存した量の数え方

const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as `${K}_${string}`;

const OWNER = id("usr", 1);
const OTHER = id("usr", 2);
const PRJ = id("prj", 5);

const human = (userId: typeof OWNER): Principal => ({ kind: "human", userId, cognitoSub: "acme-sub-1", sessionId: "acme-jti-1", boundAuthTime: "2026-12-11T03:00:00.000Z", authTime: 1 });
const delegation = (userId: typeof OWNER, scope: { projectIds: (typeof PRJ)[]; localMachines?: boolean }): Principal => ({
  kind: "delegation",
  userId,
  delegationId: id("dlg", 30),
  scope: { operations: "read", ...scope },
  clientName: "acme-agent",
});

describe("localReadAllowed", () => {
  it("持ち主本人のログインは読める", () => {
    expect(localReadAllowed(human(OWNER), OWNER)).toBe(true);
  });

  it("フラグ localMachines の立つふつうの委任で、委任した人が持ち主なら読める（範囲のプロジェクトが空でも）", () => {
    expect(localReadAllowed(delegation(OWNER, { projectIds: [], localMachines: true }), OWNER)).toBe(true);
    expect(localReadAllowed(delegation(OWNER, { projectIds: [PRJ], localMachines: true }), OWNER)).toBe(true);
  });

  it("フラグの無い委任は読めない", () => {
    expect(localReadAllowed(delegation(OWNER, { projectIds: [PRJ] }), OWNER)).toBe(false);
    expect(localReadAllowed(delegation(OWNER, { projectIds: [PRJ], localMachines: false }), OWNER)).toBe(false);
  });

  it("オーガナイザー専用の委任は、フラグが立っていても読めない", () => {
    const organizerOnly = Object.assign(delegation(OWNER, { projectIds: [PRJ], localMachines: true }), { organizerOnly: true });
    expect(localReadAllowed(organizerOnly, OWNER)).toBe(false);
  });

  it("同じチームの人を含むほかの人のログインと委任は読めない", () => {
    expect(localReadAllowed(human(OTHER), OWNER)).toBe(false);
    expect(localReadAllowed(delegation(OTHER, { projectIds: [], localMachines: true }), OWNER)).toBe(false);
  });

  it("ランナー・マシン・GitHub・見回り・DB の用意・まだ結んでいない人は読めない", () => {
    const others: Principal[] = [
      { kind: "runner", laneId: id("lane", 1), projectId: PRJ, generation: 1 },
      { kind: "machine", userId: OWNER, machineId: id("mch", 1) },
      { kind: "github" },
      { kind: "patrol" },
      { kind: "db_prep", projectId: PRJ, prepId: "prep-1" },
      { kind: "newcomer", login: { cognitoSub: "s", username: "u", sessionId: "j", idp: "google", subject: "x", authTime: 1 } },
    ];
    for (const principal of others) expect(localReadAllowed(principal, OWNER)).toBe(false);
  });
});

describe("storedBytesIn30Days", () => {
  const NOW = Date.parse("2026-12-11T03:04:05.000Z");
  const day = (offset: number) => new Date(NOW - offset * 86_400_000).toISOString().slice(0, 10);

  it("今日を含む直近 30 日の箱の合計を返す", () => {
    expect(storedBytesIn30Days({ [day(0)]: 10, [day(29)]: 5 }, NOW)).toBe(15);
  });

  it("30 日前の箱と未来の箱は数えない", () => {
    expect(storedBytesIn30Days({ [day(30)]: 100, [day(-1)]: 100 }, NOW)).toBe(0);
  });

  it("箱が無ければ 0", () => {
    expect(storedBytesIn30Days({}, NOW)).toBe(0);
    expect(storedBytesIn30Days(undefined, NOW)).toBe(0);
  });
});

// ---- 手元の会話の読み出し（local_sessions.list・local_messages.list）と最終閲覧時刻 ----
// 表は偽の表、主体は振り分けへ渡す値で決める。本物の操作の表と認可を通して確かめる

const NOW = Date.parse("2026-12-11T03:04:05.000Z");
const MCH = id("mch", 1);
const OTHER_MCH = id("mch", 2);
const DELETED_MCH = id("mch", 3);
const INCARNATION = "5b9e2c4a-7d1f-4e3b-8a6c-0f2d4e6a8b1c";
const SEC = (ms: number) => Math.floor(ms / 1000);
const ALIVE = SEC(NOW) + 30 * 86_400;
const FILE_A = "0123456789abcdef-0";
const FILE_B = "fedcba9876543210-1";

const machineOf = (userId: typeof OWNER, machineId: string, over: Partial<MachineRow> = {}): MachineRow => ({
  schema_version: 1,
  version: 1,
  incarnation: INCARNATION,
  user_id: userId,
  machine_id: machineId as MachineRow["machine_id"],
  name: "acme-pc",
  fingerprint: "SHA256:acme-fingerprint-0123456789abcdef",
  token_sha256: { current: "a".repeat(64), retired: [] },
  recent_jtis: [],
  state: "online",
  last_heartbeat_at: new Date(NOW - 60_000).toISOString(),
  created_at: "2026-12-01T00:00:00.000Z",
  ...over,
});

const sessionOf = (over: Partial<LocalSessionRow> = {}): LocalSessionRow => ({
  schema_version: 1,
  version: 1,
  incarnation: INCARNATION,
  machine_id: MCH,
  container_id: "host",
  session_id: "organizer-1",
  name: "acme-organizer",
  role: "organizer",
  started_at: "2026-12-10T00:00:00.000Z",
  files: {},
  next_seq: 0,
  last_chunk_at: "2026-12-11T03:00:00.000Z",
  expire_at: ALIVE,
  ...over,
});

type ChunkOver = Partial<ChunkRow> & { seq: number };
const chunkOf = ({ seq, ...over }: ChunkOver): ChunkRow => ({
  schema_version: 1,
  incarnation: INCARNATION,
  machine_id: MCH,
  container_id: "host",
  session_id: "organizer-1",
  seq,
  file_id: FILE_A,
  offset: 0,
  length: 3,
  sha256: "b".repeat(64),
  read_at: "2026-12-11T03:00:00.000Z",
  received_at: "2026-12-11T03:00:01.000Z",
  gap: false,
  body: new Uint8Array([1, 2, 3]),
  expire_at: ALIVE,
  ...over,
});

const statusOf = (containerId: string, sessionId: string, over: Record<string, unknown> = {}) => ({
  schema_version: 1 as const,
  version: 1,
  incarnation: INCARNATION,
  machine_id: MCH,
  container_id: containerId,
  session_id: sessionId,
  status: { schema: 1 as const, updated_at: "2026-12-11T03:03:00.000Z", model: { id: "claude-sonnet-5-5", display_name: "Sonnet 5.5" }, context: { used_percentage: 42.5 } },
  received_at: "2026-12-11T03:03:10.000Z",
  expire_at: ALIVE,
  ...over,
});

type Env = { table: FakeTable; deps: DispatchDeps; queries: KeyCondition[]; failQueries: { error: Error | null } };

// 問い合わせの数えと、読み取りの障害を起こせる Db で包んで振り分けへ渡す
function env(): Env {
  const table = fakeTable();
  table.seed("local", writeRow(machineCodec, machineOf(OWNER, MCH)));
  table.seed("local", writeRow(machineCodec, machineOf(OTHER, OTHER_MCH)));
  table.seed("local", writeRow(machineCodec, machineOf(OWNER, DELETED_MCH, { state: "deleted", deleted_at: "2026-12-10T00:00:00.000Z" })));
  const queries: KeyCondition[] = [];
  const failQueries: { error: Error | null } = { error: null };
  const db: Db = {
    ...table.db,
    async query(t, keyCond, opts) {
      queries.push(keyCond);
      if (failQueries.error !== null && keyCond.partition.value.toString().startsWith("MACHINE#")) throw failQueries.error;
      return table.db.query(t, keyCond, opts);
    },
  };
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: createLocalHandlers({}),
    scope: {
      seatsOf: async () => [],
      projectsOfTeams: async () => [],
      projectOfTarget: async (op) => localTargetOf(op),
      laneOf: async () => [],
      transferTargetOf: async () => null,
      isHumanOnlyItem: async () => false,
    },
    auth: { cognito: null, signingKey: null, webhookSecret: null, clock: createClock(() => NOW), readers: { userOfSubject: async () => null, sessionRevocation: async () => null, cognitoIdentity: async () => null, delegation: async () => null, touchDelegation: async () => {}, machine: async () => null, lane: async () => null } },
    db,
    clock: createClock(() => NOW),
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}),
  };
  return { table, deps, queries, failQueries };
}

const callOf = (operation: string, item: unknown, principal: Principal): OperationCall => ({ endpoint: "user", channel: "screen", operation, token: null, principal, items: [item], requestId: "req-1", remainingMs: () => 10_000 });
const firstOf = (result: DispatchResult): Record<string, unknown> => (result.kind === "items" ? (result.items[0] as unknown as Record<string, unknown>) : {});

type Message = { seq: number; file_id: string; offset: number; length: number; gap: boolean; gap_reason: string | null; body: string | null };
type MessagesOk = { ok: true; items: Message[]; next_cursor: string | null };

const messagesItem = (over: Record<string, unknown> = {}) => ({ machine_id: MCH, container_id: "host", session_id: "organizer-1", ...over });
const listMessages = async (e: Env, over: Record<string, unknown> = {}, principal: Principal = human(OWNER)): Promise<Record<string, unknown>> =>
  firstOf(await dispatch(callOf("local_messages.list", messagesItem(over), principal), e.deps));
const messagesOk = (r: Record<string, unknown>): MessagesOk => {
  expect(r["ok"]).toBe(true);
  return r as unknown as MessagesOk;
};
const seedChunks = (e: Env, seqs: readonly number[], over: Partial<ChunkRow> = {}) => {
  for (const seq of seqs) e.table.seed("local", writeRow(chunkCodec, chunkOf({ seq, ...over })));
};
const seedSession = (e: Env, over: Partial<LocalSessionRow> = {}) => e.table.seed("local", writeRow(localSessionCodec, sessionOf(over)));
const base = 1_767_000_000_000;
const seqRange = (count: number, from = base) => Array.from({ length: count }, (_, i) => from + i);

describe("localMessagesListHandler", () => {
  it("連番の順に出て、本文が保存したバイト列と同じ（UTF-8 の文字の途中で切れたチャンクを含む）", async () => {
    const e = env();
    seedSession(e);
    const original = new TextEncoder().encode("日本語の会話");
    // 文字の途中（4 バイト目）で切る。挿入の順は連番と逆にする
    e.table.seed("local", writeRow(chunkCodec, chunkOf({ seq: base + 2, offset: 4, length: original.length - 4, body: original.slice(4) })));
    e.table.seed("local", writeRow(chunkCodec, chunkOf({ seq: base + 1, offset: 0, length: 4, body: original.slice(0, 4) })));
    const out = messagesOk(await listMessages(e));
    expect(out.items.map((m) => m.seq)).toEqual([base + 1, base + 2]);
    const joined = Buffer.concat(out.items.map((m) => Buffer.from(m.body ?? "", "base64")));
    expect(new Uint8Array(joined)).toEqual(original);
    expect(out.next_cursor).toBeNull();
  });

  it("桁の違う連番も数の順に出る（作り直した後の大きな連番が後ろに来る）", async () => {
    const e = env();
    seedSession(e);
    seedChunks(e, [9_999_999_999_999, 1_767_000_000_000, 1_900_000_000_000]);
    expect(messagesOk(await listMessages(e)).items.map((m) => m.seq)).toEqual([1_767_000_000_000, 1_900_000_000_000, 9_999_999_999_999]);
  });

  it("49 チャンクは next_cursor が null、50 チャンクちょうどで最後の連番が入る", async () => {
    const e = env();
    seedSession(e);
    seedChunks(e, seqRange(49));
    expect(messagesOk(await listMessages(e)).next_cursor).toBeNull();
    seedChunks(e, [base + 49]);
    const out = messagesOk(await listMessages(e));
    expect(out.items).toHaveLength(50);
    expect(out.next_cursor).toBe(String(base + 49));
  });

  it("51 チャンクは 50 件で切り、カーソルの次から残りが出て next_cursor が null になる", async () => {
    const e = env();
    seedSession(e);
    seedChunks(e, seqRange(51));
    const first = messagesOk(await listMessages(e));
    expect(first.items).toHaveLength(50);
    const second = messagesOk(await listMessages(e, { cursor: first.next_cursor }));
    expect(second.items.map((m) => m.seq)).toEqual([base + 50]);
    expect(second.next_cursor).toBeNull();
  });

  it("limit を小さくするとその数で切り、next_cursor が入る", async () => {
    const e = env();
    seedSession(e);
    seedChunks(e, seqRange(10));
    const out = messagesOk(await listMessages(e, { limit: 3 }));
    expect(out.items.map((m) => m.seq)).toEqual(seqRange(3));
    expect(out.next_cursor).toBe(String(base + 2));
  });

  it("本文の合計が 4 MB を超える手前で切り、next_cursor が入る。ちょうど 4 MB なら切らない", async () => {
    const e = env();
    seedSession(e);
    const body = new Uint8Array(262_144).fill(7);
    seedChunks(e, seqRange(16), { body, length: body.length });
    const exact = messagesOk(await listMessages(e));
    expect(exact.items).toHaveLength(16);
    expect(exact.next_cursor).toBeNull();
    seedChunks(e, [base + 16], { body, length: body.length });
    const cut = messagesOk(await listMessages(e));
    expect(cut.items).toHaveLength(16);
    expect(cut.next_cursor).toBe(String(base + 15));
  });

  it("本文の上限は要求の全体で共有し、2 つの会話の一括取得でも合計 4 MB で切って、尽きた後の要素は空で続きのカーソルが入る", async () => {
    const e = env();
    seedSession(e);
    seedSession(e, { session_id: "organizer-2" });
    const body = new Uint8Array(262_144).fill(7);
    seedChunks(e, seqRange(16), { body, length: body.length });
    seedChunks(e, seqRange(16), { session_id: "organizer-2", body, length: body.length });
    const call: OperationCall = { ...callOf("local_messages.list", messagesItem(), human(OWNER)), items: [messagesItem(), messagesItem({ session_id: "organizer-2" }), messagesItem({ session_id: "organizer-2", direction: "older" })] };
    const result = await dispatch(call, e.deps);
    const [first, second, third] = (result.kind === "items" ? result.items : []).map((r) => messagesOk(r as unknown as Record<string, unknown>));
    expect(first?.items).toHaveLength(16);
    expect(first?.next_cursor).toBeNull();
    expect(second?.items).toEqual([]);
    expect(second?.next_cursor).toBe(String(base - 1));
    expect(third?.items).toEqual([]);
    expect(third?.next_cursor).toBe(String(base + 16));
    // 続きのカーソルで別の要求として読むと、その会話の先頭から出る
    const next = messagesOk(await listMessages(e, { session_id: "organizer-2", cursor: second?.next_cursor }));
    expect(next.items.map((m) => m.seq)).toEqual(seqRange(16));
    const total = JSON.stringify(result).length;
    expect(total).toBeLessThan(6 * 1024 * 1024);
  });

  it("direction: older は、カーソルが無ければ最も新しい 50 チャンクが古い順に出て、next_cursor が最も古い連番になる", async () => {
    const e = env();
    seedSession(e);
    seedChunks(e, seqRange(120));
    const first = messagesOk(await listMessages(e, { direction: "older" }));
    expect(first.items.map((m) => m.seq)).toEqual(seqRange(50, base + 70));
    expect(first.next_cursor).toBe(String(base + 70));
    const second = messagesOk(await listMessages(e, { direction: "older", cursor: first.next_cursor }));
    expect(second.items.map((m) => m.seq)).toEqual(seqRange(50, base + 20));
    expect(second.next_cursor).toBe(String(base + 20));
    const third = messagesOk(await listMessages(e, { direction: "older", cursor: second.next_cursor }));
    expect(third.items.map((m) => m.seq)).toEqual(seqRange(20));
    expect(third.next_cursor).toBeNull();
  });

  it("older で末尾のページが 50 件に満たなければ古い順に全部出て、next_cursor が null", async () => {
    const e = env();
    seedSession(e);
    seedChunks(e, seqRange(5));
    const out = messagesOk(await listMessages(e, { direction: "older" }));
    expect(out.items.map((m) => m.seq)).toEqual(seqRange(5));
    expect(out.next_cursor).toBeNull();
  });

  it("older で連番 0 のカーソルは空を返す", async () => {
    const e = env();
    seedSession(e);
    seedChunks(e, [0, 1]);
    const out = messagesOk(await listMessages(e, { direction: "older", cursor: "0" }));
    expect(out.items).toEqual([]);
    expect(out.next_cursor).toBeNull();
  });

  it("欠落範囲のマーカーは本文が null で gap_reason が付く", async () => {
    const e = env();
    seedSession(e);
    e.table.seed("local", writeRow(chunkCodec, chunkOf({ seq: base, gap: true, gap_reason: "paused", sha256: "", body: undefined, length: 100 })));
    seedChunks(e, [base + 1]);
    const out = messagesOk(await listMessages(e));
    expect(out.items[0]).toMatchObject({ gap: true, gap_reason: "paused", body: null });
    expect(out.items[1]).toMatchObject({ gap: false, gap_reason: null, body: Buffer.from([1, 2, 3]).toString("base64") });
  });

  it("コンテナの ID の違う同じ名前のラッパーの会話・名前の似たラッパーの会話・サブエージェントの会話のチャンクが混ざらない", async () => {
    const e = env();
    for (const [container, wrapper] of [["host", "a"], ["host", "a-b"], ["host", "a.b"], ["dev-1", "a"]] as const) {
      seedSession(e, { container_id: container, session_id: wrapper });
    }
    seedSession(e, { container_id: "host", session_id: "a", agent_id: "agent1" });
    seedChunks(e, [base], { session_id: "a", file_id: FILE_A });
    seedChunks(e, [base + 1], { session_id: "a-b", file_id: FILE_A });
    seedChunks(e, [base + 2], { session_id: "a.b", file_id: FILE_A });
    seedChunks(e, [base + 3], { container_id: "dev-1", session_id: "a", file_id: FILE_A });
    seedChunks(e, [base + 4], { session_id: "a", agent_id: "agent1", file_id: FILE_B });
    const seqsOf = async (over: Record<string, unknown>) => messagesOk(await listMessages(e, over)).items.map((m) => m.seq);
    expect(await seqsOf({ session_id: "a" })).toEqual([base]);
    expect(await seqsOf({ session_id: "a-b" })).toEqual([base + 1]);
    expect(await seqsOf({ session_id: "a.b" })).toEqual([base + 2]);
    expect(await seqsOf({ container_id: "dev-1", session_id: "a" })).toEqual([base + 3]);
    expect(await seqsOf({ session_id: "a", agent_id: "agent1" })).toEqual([base + 4]);
  });

  it("TTL を過ぎてまだ消えていないチャンクは出さない", async () => {
    const e = env();
    seedSession(e);
    seedChunks(e, [base], { expire_at: SEC(NOW) });
    seedChunks(e, [base + 1], { expire_at: SEC(NOW) + 1 });
    expect(messagesOk(await listMessages(e)).items.map((m) => m.seq)).toEqual([base + 1]);
  });

  it("カーソルが連番の形でなければ 400 item_invalid", async () => {
    const e = env();
    seedSession(e);
    expect(await listMessages(e, { cursor: "abc" })).toMatchObject({ ok: false, status: 400, reason: "item_invalid" });
  });

  it("登録を解除したマシン・ほかの人のマシン・無いマシン・無い会話は 404", async () => {
    const e = env();
    seedSession(e);
    seedSession(e, { machine_id: DELETED_MCH });
    seedSession(e, { machine_id: OTHER_MCH });
    for (const machine of [DELETED_MCH, OTHER_MCH, id("mch", 99)]) {
      expect(await listMessages(e, { machine_id: machine })).toMatchObject({ ok: false, status: 404, reason: "not_found" });
    }
    expect(await listMessages(e, { session_id: "nothing" })).toMatchObject({ ok: false, status: 404, reason: "not_found" });
  });

  it("同じチームを含むほかの人のログイン・フラグの無い委任・オーガナイザー専用の委任は 404、フラグの立つ委任は読める", async () => {
    const e = env();
    seedSession(e);
    seedChunks(e, [base]);
    const organizerOnly = Object.assign(delegation(OWNER, { projectIds: [PRJ], localMachines: true }), { organizerOnly: true });
    for (const principal of [human(OTHER), delegation(OWNER, { projectIds: [PRJ] }), delegation(OTHER, { projectIds: [], localMachines: true }), organizerOnly]) {
      expect(await listMessages(e, {}, principal)).toMatchObject({ ok: false, status: 404, reason: "not_found" });
    }
    expect(messagesOk(await listMessages(e, {}, delegation(OWNER, { projectIds: [], localMachines: true }))).items).toHaveLength(1);
  });
});

describe("最終閲覧時刻（touchReadMark）と requestIntervalOf", () => {
  const readMarkOf = (e: Env) => e.table.row("local", { pk: `USER#${OWNER}`, sk: "LOCAL_READ" });
  const seedMark = (e: Env, readAtMs: number) =>
    e.table.seed("local", writeRow(readMarkCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, read_at: new Date(readAtMs).toISOString(), expire_at: SEC(readAtMs) + 86_400 }));
  const setup = () => {
    const e = env();
    seedSession(e);
    seedChunks(e, [base]);
    return e;
  };

  it("本人のログインの読み出しが最終閲覧時刻を今の時刻で書き、TTL は 1 日", async () => {
    const e = setup();
    await listMessages(e);
    expect(readMarkOf(e)).toMatchObject({ user_id: OWNER, read_at: new Date(NOW).toISOString(), expire_at: SEC(NOW) + 86_400 });
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW)).toBe(2);
  });

  it("local_sessions.list の読み出しも書く", async () => {
    const e = setup();
    await dispatch(callOf("local_sessions.list", {}, human(OWNER)), e.deps);
    expect(readMarkOf(e)?.["read_at"]).toBe(new Date(NOW).toISOString());
  });

  it("10 秒以内の 2 回目は書かず、10 秒を過ぎれば書く", async () => {
    const e = setup();
    seedMark(e, NOW - 9_999);
    await listMessages(e);
    expect(readMarkOf(e)?.["read_at"]).toBe(new Date(NOW - 9_999).toISOString());
    seedMark(e, NOW - 10_000);
    await listMessages(e);
    expect(readMarkOf(e)?.["read_at"]).toBe(new Date(NOW).toISOString());
  });

  it("委任の読み出しは書かない", async () => {
    const e = setup();
    const d = delegation(OWNER, { projectIds: [], localMachines: true });
    expect(messagesOk(await listMessages(e, {}, d)).items).toHaveLength(1);
    await dispatch(callOf("local_sessions.list", {}, d), e.deps);
    expect(readMarkOf(e)).toBeUndefined();
  });

  it("読めない主体（ほかの人）の読み出しも、持ち主の時刻を書かない", async () => {
    const e = setup();
    await listMessages(e, {}, human(OTHER));
    expect(readMarkOf(e)).toBeUndefined();
    expect(e.table.row("local", { pk: `USER#${OTHER}`, sk: "LOCAL_READ" })).toBeUndefined();
  });

  it("書き込みの障害があっても読み出しの応答が変わらない", async () => {
    const e = setup();
    const ok = await listMessages(e);
    e.table.remove("local", { pk: `USER#${OWNER}`, sk: "LOCAL_READ" });
    e.table.failNext("unavailable");
    expect(await listMessages(e)).toEqual(ok);
    expect(readMarkOf(e)).toBeUndefined();
  });

  it("touchReadMark: 条件に外れた書き込みは投げず、起こす印も返さない", async () => {
    const e = setup();
    seedMark(e, NOW - 60_000);
    const stale = e.table.row("local", { pk: `USER#${OWNER}`, sk: "LOCAL_READ" });
    // 読んだ後に別の読み出しが先に書いた
    const racing: Db = {
      ...e.table.db,
      async get(table, key, consistent) {
        const row = await e.table.db.get(table, key, consistent);
        seedMark(e, NOW - 5_000);
        return row ?? stale ?? null;
      },
    };
    await expect(touchReadMark({}, racing, OWNER, NOW)).resolves.toBe(false);
    expect(readMarkOf(e)?.["read_at"]).toBe(new Date(NOW - 5_000).toISOString());
  });

  it("touchReadMark: 前の時刻が 30 秒より古いか無いときだけ、起こす印（true）を返す", async () => {
    const e = setup();
    await expect(touchReadMark({}, e.deps.db, OWNER, NOW)).resolves.toBe(true);
    seedMark(e, NOW - 30_000);
    await expect(touchReadMark({}, e.deps.db, OWNER, NOW)).resolves.toBe(false);
    seedMark(e, NOW - 30_001);
    await expect(touchReadMark({}, e.deps.db, OWNER, NOW)).resolves.toBe(true);
    seedMark(e, NOW - 10_000);
    await expect(touchReadMark({}, e.deps.db, OWNER, NOW)).resolves.toBe(false);
  });

  it("touchReadMark: 読み取りの障害でも投げない", async () => {
    const e = setup();
    e.table.failReads(new Error("DynamoDB の障害"));
    await expect(touchReadMark({}, e.deps.db, OWNER, NOW)).resolves.toBe(false);
  });

  it("requestIntervalOf は 30 秒ちょうどまでが 2、31 秒で 60、行が無ければ 60", async () => {
    const e = setup();
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW)).toBe(60);
    seedMark(e, NOW - 30_000);
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW)).toBe(2);
    seedMark(e, NOW - 31_000);
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW)).toBe(60);
  });

  it("requestIntervalOf は読み取りの障害と読めない行で 60", async () => {
    const e = setup();
    seedMark(e, NOW - 1_000);
    e.table.seed("local", { pk: `USER#${OWNER}`, sk: "LOCAL_READ", schema_version: 1, version: 1, read_at: "壊れた値" });
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW)).toBe(60);
    seedMark(e, NOW - 1_000);
    e.table.failReads(new Error("DynamoDB の障害"));
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW)).toBe(60);
  });
});

describe("readSessions・readSubagentSessions・readStatuses", () => {

  function seedFour(e: Env) {
    // ホストと 2 つのコンテナの 4 本の会話に、チャンクとサブエージェントの会話を付ける
    for (const [container, wrapper] of [["host", "organizer-1"], ["dev-1", "lane-1"], ["dev-1", "lane-2"], ["dev-2", "lane-3"]] as const) {
      seedSession(e, { container_id: container, session_id: wrapper });
      seedChunks(e, [base, base + 1, base + 2], { container_id: container, session_id: wrapper });
      seedSession(e, { container_id: container, session_id: wrapper, agent_id: "agent1", parent_file_id: FILE_A, tool_use_id: "toolu_1" });
      seedChunks(e, [base + 3], { container_id: container, session_id: wrapper, agent_id: "agent1" });
    }
  }

  it("チャンクとサブエージェントの会話があっても本体の 4 件だけが返り、問い合わせが 5 回", async () => {
    const e = env();
    seedFour(e);
    e.queries.length = 0;
    const rows = await readSessions(e.deps.db, MCH);
    expect(rows.map((r) => `${r.container_id}/${r.session_id}`)).toEqual(["dev-1/lane-1", "dev-1/lane-2", "dev-2/lane-3", "host/organizer-1"]);
    expect(rows.every((r) => r.agent_id === undefined)).toBe(true);
    expect(e.queries).toHaveLength(5);
  });

  it("チャンクが 0 件の会話も返り、会話が 0 件なら問い合わせ 1 回で空", async () => {
    const e = env();
    expect(await readSessions(e.deps.db, MCH)).toEqual([]);
    seedSession(e);
    e.queries.length = 0;
    expect(await readSessions(e.deps.db, MCH)).toHaveLength(1);
    expect(e.queries).toHaveLength(2);
  });

  it("ラッパーの ID が a・a-b・a.b の会話が混ざらず、a のサブエージェントの会話が a-b に入らない", async () => {
    const e = env();
    for (const wrapper of ["a", "a-b", "a.b", "a_c"]) {
      seedSession(e, { session_id: wrapper });
      seedChunks(e, [base], { session_id: wrapper });
    }
    seedSession(e, { session_id: "a", agent_id: "x1" });
    seedChunks(e, [base + 1], { session_id: "a", agent_id: "x1" });
    seedSession(e, { session_id: "a-b", agent_id: "y1" });
    expect((await readSessions(e.deps.db, MCH)).map((r) => r.session_id)).toEqual(["a", "a-b", "a.b", "a_c"]);
    expect((await readSubagentSessions(e.deps.db, MCH, "host", "a", NOW)).map((r) => r.agent_id)).toEqual(["x1"]);
    expect((await readSubagentSessions(e.deps.db, MCH, "host", "a-b", NOW)).map((r) => r.agent_id)).toEqual(["y1"]);
    expect(await readSubagentSessions(e.deps.db, MCH, "host", "a.b", NOW)).toEqual([]);
  });

  it("readSubagentSessions は、その本体のサブエージェントの会話だけを最後のチャンクの新しい順に返し、200 本で切る", async () => {
    const e = env();
    seedSession(e);
    seedSession(e, { session_id: "other" });
    seedSession(e, { session_id: "other", agent_id: "zz" });
    for (let i = 0; i < 201; i += 1) {
      const agent = `agent${String(i).padStart(3, "0")}`;
      seedSession(e, { agent_id: agent, last_chunk_at: new Date(NOW - i * 1000).toISOString() });
    }
    const rows = await readSubagentSessions(e.deps.db, MCH, "host", "organizer-1", NOW);
    expect(rows).toHaveLength(200);
    expect(rows.every((r) => r.session_id === "organizer-1")).toBe(true);
    expect(rows[0]?.agent_id).toBe("agent000");
    const times = rows.map((r) => r.last_chunk_at ?? "");
    expect([...times].sort().reverse()).toEqual(times);
  });

  it("readSubagentSessions は TTL を過ぎた行を数えずに読み進め、先に並ぶ 200 行が期限切れでも後ろの期限内の会話を返す", async () => {
    const e = env();
    seedSession(e);
    for (let i = 0; i < 200; i += 1) seedSession(e, { agent_id: `agent${String(i).padStart(3, "0")}`, expire_at: SEC(NOW) });
    seedSession(e, { agent_id: "zz-alive" });
    const rows = await readSubagentSessions(e.deps.db, MCH, "host", "organizer-1", NOW);
    expect(rows.map((r) => r.agent_id)).toEqual(["zz-alive"]);
  });

  it("readSession は本体とサブエージェントの会話の行を読み、無ければ null", async () => {
    const e = env();
    seedSession(e);
    seedSession(e, { agent_id: "agent1" });
    expect((await readSession(e.deps.db, MCH, "host", "organizer-1", null))?.agent_id).toBeUndefined();
    expect((await readSession(e.deps.db, MCH, "host", "organizer-1", "agent1"))?.agent_id).toBe("agent1");
    expect(await readSession(e.deps.db, MCH, "host", "organizer-1", "agent2")).toBeNull();
    expect(await readSession(e.deps.db, MCH, "dev-1", "organizer-1", null)).toBeNull();
  });

  it("readStatuses は TTL を過ぎた行を除き、<コンテナの ID>#<ラッパーの ID> から行への写像を返す", async () => {
    const e = env();
    e.table.seed("local", writeRow(statusCodec, statusOf("host", "organizer-1")));
    e.table.seed("local", writeRow(statusCodec, statusOf("dev-1", "lane-1")));
    e.table.seed("local", writeRow(statusCodec, statusOf("dev-1", "lane-2", { expire_at: SEC(NOW) })));
    const map = await readStatuses(e.deps.db, MCH, NOW);
    expect([...map.keys()].sort()).toEqual(["dev-1#lane-1", "host#organizer-1"]);
  });
});

type SessionItem = Record<string, unknown> & { machine_id: string; container_id: string; session_id: string; agent_id: string | null; place: unknown; place_state: string; status: unknown; status_received_at: string | null };
type SessionsOk = { ok: true; items: SessionItem[]; next_cursor: string | null };

describe("localSessionsListHandler", () => {
  const listSessions = async (e: Env, item: Record<string, unknown> = {}, principal: Principal = human(OWNER)): Promise<SessionsOk> => {
    const r = firstOf(await dispatch(callOf("local_sessions.list", item, principal), e.deps));
    expect(r["ok"]).toBe(true);
    return r as unknown as SessionsOk;
  };
  const keyOf = (i: SessionItem) => `${i.container_id}/${i.session_id}${i.agent_id === null ? "" : `#${i.agent_id}`}`;

  it("行ごとに place・place_state とセッションの状態が付き、本体だけが返る", async () => {
    const e = env();
    e.table.seed(
      "local",
      writeRow(machineCodec, machineOf(OWNER, MCH, { places: [
        { container_id: "dev-1", container_name: "dev-1", state: "running", last_seen_at: "2026-12-11T03:00:00.000Z" },
        { container_id: "dev-2", container_name: null, state: "removed", last_seen_at: "2026-12-01T03:00:00.000Z", removed_at: "2026-12-02T00:00:00.000Z" },
      ] })),
    );
    seedSession(e);
    seedSession(e, { container_id: "dev-1", container_name: "dev-1", session_id: "lane-1", role: "conductor" });
    seedSession(e, { container_id: "dev-2", session_id: "lane-2", role: "conductor" });
    seedSession(e, { container_id: "dev-9", session_id: "lane-9", role: "conductor" });
    seedSession(e, { agent_id: "agent1" });
    e.table.seed("local", writeRow(statusCodec, statusOf("host", "organizer-1")));
    const out = await listSessions(e);
    const byKey = new Map(out.items.map((i) => [keyOf(i), i]));
    expect([...byKey.keys()].sort()).toEqual(["dev-1/lane-1", "dev-2/lane-2", "dev-9/lane-9", "host/organizer-1"]);
    expect(byKey.get("host/organizer-1")).toMatchObject({ place: { kind: "host", name: null }, place_state: "online", agent_id: null, parent_file_id: null, tool_use_id: null, status_received_at: "2026-12-11T03:03:10.000Z" });
    expect((byKey.get("host/organizer-1")?.status as { model: { id: string } }).model.id).toBe("claude-sonnet-5-5");
    expect(byKey.get("dev-1/lane-1")).toMatchObject({ place: { kind: "container", name: "dev-1" }, place_state: "running", status: null, status_received_at: null });
    expect(byKey.get("dev-2/lane-2")).toMatchObject({ place: { kind: "container", name: null }, place_state: "removed" });
    expect(byKey.get("dev-9/lane-9")).toMatchObject({ place_state: "unknown" });
    expect(out.next_cursor).toBeNull();
  });

  it("ホストの会話の place_state は、最後のハートビートから導いたマシンの状態（古ければ offline）。一時停止のマシンの会話も出る", async () => {
    const e = env();
    e.table.seed("local", writeRow(machineCodec, machineOf(OWNER, MCH, { last_heartbeat_at: new Date(NOW - 700_000).toISOString(), paused: true })));
    seedSession(e);
    const out = await listSessions(e);
    expect(out.items.map((i) => i.place_state)).toEqual(["offline"]);
  });

  it("状態の行が TTL を過ぎていれば status は null", async () => {
    const e = env();
    seedSession(e);
    e.table.seed("local", writeRow(statusCodec, statusOf("host", "organizer-1", { expire_at: SEC(NOW) })));
    const out = await listSessions(e);
    expect(out.items[0]).toMatchObject({ status: null, status_received_at: null });
  });

  it("TTL を過ぎてまだ消えていない会話の行は出さない", async () => {
    const e = env();
    seedSession(e, { expire_at: SEC(NOW) });
    seedSession(e, { session_id: "organizer-2" });
    expect((await listSessions(e)).items.map((i) => i.session_id)).toEqual(["organizer-2"]);
  });

  it("machine_id で 1 台に絞れる。ほかの人のマシンと登録を解除したマシンを指しても空", async () => {
    const e = env();
    const second = id("mch", 4);
    e.table.seed("local", writeRow(machineCodec, machineOf(OWNER, second)));
    seedSession(e);
    seedSession(e, { machine_id: second, session_id: "organizer-2" });
    seedSession(e, { machine_id: OTHER_MCH, session_id: "organizer-9" });
    seedSession(e, { machine_id: DELETED_MCH, session_id: "organizer-8" });
    expect((await listSessions(e)).items.map((i) => i.session_id).sort()).toEqual(["organizer-1", "organizer-2"]);
    expect((await listSessions(e, { machine_id: second })).items.map((i) => i.session_id)).toEqual(["organizer-2"]);
    expect((await listSessions(e, { machine_id: OTHER_MCH })).items).toEqual([]);
    expect((await listSessions(e, { machine_id: DELETED_MCH })).items).toEqual([]);
  });

  it("container_id と session_id を渡すと、本体とそのサブエージェントの会話が返り、サブエージェントの会話に印が付いて status が null", async () => {
    const e = env();
    seedSession(e);
    seedSession(e, { session_id: "organizer-2" });
    seedSession(e, { agent_id: "agent1", parent_file_id: FILE_A, tool_use_id: "toolu_1", name: "acme-sub" });
    seedSession(e, { session_id: "organizer-2", agent_id: "agent9" });
    e.table.seed("local", writeRow(statusCodec, statusOf("host", "organizer-1")));
    const out = await listSessions(e, { container_id: "host", session_id: "organizer-1" });
    expect(out.items.map(keyOf)).toEqual(["host/organizer-1", "host/organizer-1#agent1"]);
    expect(out.items[1]).toMatchObject({ agent_id: "agent1", parent_file_id: FILE_A, tool_use_id: "toolu_1", status: null, status_received_at: null });
    expect(out.items[0]?.status).not.toBeNull();
  });

  it("サブエージェントの会話が 201 本あれば、本体と 200 本が返る", async () => {
    const e = env();
    seedSession(e);
    for (let i = 0; i < 201; i += 1) seedSession(e, { agent_id: `agent${String(i).padStart(3, "0")}` });
    const out = await listSessions(e, { container_id: "host", session_id: "organizer-1" });
    expect(out.items).toHaveLength(201);
  });

  it("ほかの人のログイン・フラグの無い委任・オーガナイザー専用の委任には何も出さない（I30）", async () => {
    const e = env();
    seedSession(e);
    e.table.seed("local", writeRow(statusCodec, statusOf("host", "organizer-1")));
    const organizerOnly = Object.assign(delegation(OWNER, { projectIds: [PRJ], localMachines: true }), { organizerOnly: true });
    for (const principal of [human(OTHER), delegation(OWNER, { projectIds: [PRJ] }), delegation(OTHER, { projectIds: [], localMachines: true }), organizerOnly]) {
      expect((await listSessions(e, {}, principal)).items).toEqual([]);
    }
    expect((await listSessions(e, {}, delegation(OWNER, { projectIds: [], localMachines: true }))).items).toHaveLength(1);
  });

  it("状態の行の読み取りの障害で応答が 503 になる（空の一覧にしない）", async () => {
    const e = env();
    seedSession(e);
    e.failQueries.error = new Error("DynamoDB の障害");
    expect((await dispatch(callOf("local_sessions.list", {}, human(OWNER)), e.deps)).kind).toBe("problem");
  });
});

describe("localTargetOf", () => {
  it("local_sessions.list と local_messages.list の対象を none にし、ほかの操作は null", () => {
    const targets = OPERATIONS.flatMap((op) => {
      const target = localTargetOf(op);
      return target === null ? [] : [[op.name, target] as const];
    });
    expect(targets).toEqual([["local_sessions.list", { kind: "none" }], ["local_messages.list", { kind: "none" }]]);
  });
});

// ---- 見る人が来たら、持ち主のすべてのマシンの接続へ wake を送る（wakeMachines・touchReadMark） ----

describe("wake の通知", () => {
  const OWNER_MCH_2 = id("mch", 4);
  const connectionOf = (machineId: string, connectionId: string) =>
    writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, machine_id: machineId as MachineRow["machine_id"], connection_id: connectionId, connected_at: new Date(NOW).toISOString(), expire_at: SEC(NOW) + 3600 });
  const withConnections = () => {
    const e = env();
    const connections = fakeConnections();
    e.table.seed("local", writeRow(machineCodec, machineOf(OWNER, OWNER_MCH_2)));
    e.table.seed("local", connectionOf(MCH, "conn-a"));
    e.table.seed("local", connectionOf(OWNER_MCH_2, "conn-b"));
    // ほかの人のマシンの接続は起こさない
    e.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OTHER, machine_id: OTHER_MCH, connection_id: "conn-other", connected_at: new Date(NOW).toISOString(), expire_at: SEC(NOW) + 3600 }));
    const deps: DispatchDeps = { ...e.deps, handlers: createLocalHandlers({ connections }) };
    return { e, connections, deps };
  };
  const read = (deps: DispatchDeps, at: number) => dispatch(callOf("local_sessions.list", {}, human(OWNER)), { ...deps, clock: createClock(() => at), auth: { ...deps.auth, clock: createClock(() => at) } });
  const seedMark = (e: Env, readAtMs: number) => e.table.seed("local", writeRow(readMarkCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, read_at: new Date(readAtMs).toISOString(), expire_at: SEC(readAtMs) + 86_400 }));

  it("最初の読み出しで、持ち主のすべてのマシンの接続へ wake が 1 回ずつ送られる", async () => {
    const { connections, deps } = withConnections();
    await read(deps, NOW);
    expect(connections.posted.map((p) => p.connectionId).sort()).toEqual(["conn-a", "conn-b"]);
    expect(connections.posted.every((p) => p.data === '{"type":"wake"}')).toBe(true);
  });

  it("前の時刻が 10 秒以内と 30 秒以内の読み出しでは送らない。30 秒より古ければ送る", async () => {
    const { e, connections, deps } = withConnections();
    seedMark(e, NOW - 5_000);
    await read(deps, NOW);
    seedMark(e, NOW - 20_000);
    await read(deps, NOW);
    seedMark(e, NOW - 30_000);
    await read(deps, NOW);
    expect(connections.posted).toHaveLength(0);
    seedMark(e, NOW - 30_001);
    await read(deps, NOW);
    expect(connections.posted).toHaveLength(2);
  });

  it("委任の読み出しは最終閲覧時刻を書かず、wake も送らない", async () => {
    const { connections, deps } = withConnections();
    await dispatch(callOf("local_sessions.list", {}, delegation(OWNER, { projectIds: [], localMachines: true })), deps);
    expect(connections.posted).toHaveLength(0);
  });

  it("410 の接続の行は、その接続 ID を条件に消える。ほかの接続は起こす", async () => {
    const { e, connections, deps } = withConnections();
    connections.gone.add("conn-a");
    await read(deps, NOW);
    expect(e.table.row("local", { pk: `USER#${OWNER}`, sk: `CONNECTION#${MCH}` })).toBeUndefined();
    expect(e.table.row("local", { pk: `USER#${OWNER}`, sk: `CONNECTION#${OWNER_MCH_2}` })).toBeDefined();
    expect(connections.posted.map((p) => p.connectionId)).toEqual(["conn-b"]);
  });

  it("消す間に新しい接続の行に替わっていれば、その行は消さない", async () => {
    const { e, connections, deps } = withConnections();
    connections.gone.add("conn-a");
    const original = connections.post.bind(connections);
    connections.post = async (connectionId, data) => {
      // 古い接続へ送っている間に、同じマシンが新しい接続をつないだ
      e.table.seed("local", connectionOf(MCH, "conn-new"));
      return original(connectionId, data);
    };
    await read(deps, NOW);
    expect(e.table.row("local", { pk: `USER#${OWNER}`, sk: `CONNECTION#${MCH}` })).toMatchObject({ connection_id: "conn-new" });
  });

  it("送る要求の失敗は投げず、読み出しの応答を変えない", async () => {
    const { e, deps } = withConnections();
    const failing = { posted: [], deleted: [], gone: new Set<string>(), post: async () => { throw new Error("boom"); }, delete: async () => {} };
    const result = await dispatch(callOf("local_sessions.list", {}, human(OWNER)), { ...deps, handlers: createLocalHandlers({ connections: failing }) });
    expect(result.kind).toBe("items");
    expect(e.table.row("local", { pk: `USER#${OWNER}`, sk: "LOCAL_READ" })).toBeDefined();
  });

  it("接続の送り手が無い環境では、起こさずに読み出しだけ通る", async () => {
    const e = env();
    expect((await dispatch(callOf("local_sessions.list", {}, human(OWNER)), e.deps)).kind).toBe("items");
  });
});
