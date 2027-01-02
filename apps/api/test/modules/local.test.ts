import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { chunkCodec, connectionCodec, localInputCodec, localSessionCodec, machineCodec, machineCountCodec, readMarkCodec, sessionContainerCodec, statusCodec, type ChunkRow, type LocalInputRow, type LocalSessionRow, type MachineRow } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { triageReportText } from "@nd-factory/contracts/triage";
import { createClock } from "@nd-factory/core/clock";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, KeyCondition, StoredRow } from "@nd-factory/core/db";
import { dispatch, type DispatchDeps, type DispatchResult, type HandlerContext, type OperationCall } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { createLocalHandlers, localTargetOf } from "../../src/modules/local/index.ts";
import { addStoredBytes, judgeStorage, storedBytesIn30Days } from "../../src/modules/local/quota.ts";
import { judgeOffset } from "../../src/modules/local/accept.ts";
import { readSession, readSessions, readStatuses, readSubagentSessions, requestIntervalOf } from "../../src/modules/local/rows.ts";
import { inputResultsCreate, inputsList } from "../../src/modules/local/inputs.ts";
import { touchReadMark } from "../../src/modules/local/reads.ts";
import { localReadAllowed } from "../../src/modules/local/visibility.ts";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { fakeConnections } from "./machine-harness.ts";
import * as mh from "./machine-harness.ts";
import { splitStored } from "./machine-split.ts";
import { createHash } from "node:crypto";
import { tailCodec } from "@nd-factory/contracts/rows/local";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { createMachineHandler, machineTargetOf } from "../../src/modules/machines/index.ts";
import { machinesDeleteHandler } from "../../src/modules/machines/registry.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";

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

  it("マシン・GitHub・見回り・DB の用意・まだ結んでいない人は読めない", () => {
    const others: Principal[] = [
      { kind: "machine", userId: OWNER, machineId: id("mch", 1) },
      { kind: "github" },
      { kind: "patrol" },
      { kind: "db_prep", projectId: PRJ, prepId: "prep-1" },
      { kind: "newcomer", login: { cognitoSub: "s", username: "u", sessionId: "j", idp: "google", subject: "x", authTime: 1, accountLabel: null, emailVerified: false } },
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
  container_id: "dev-0",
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
  container_id: "dev-0",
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
    async getMany(...args) {
      if (failQueries.error !== null) throw failQueries.error;
      return table.db.getMany(...args);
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
      isHumanOnlyItem: async () => false, isMissionClosedItem: async () => true,
    },
    auth: { cognito: null, webhookSecret: null, clock: createClock(() => NOW), readers: { userOfSubject: async () => null, loginState: async () => ({ binding: null, revocation: null }), cognitoIdentity: async () => null, delegation: async () => null, touchDelegation: async () => {}, machine: async () => null, mission: async () => null, connectedSession: async () => null } },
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

const messagesItem = (over: Record<string, unknown> = {}) => ({ machine_id: MCH, container_id: "dev-0", session_id: "organizer-1", ...over });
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
    for (const [container, wrapper] of [["dev-0", "a"], ["dev-0", "a-b"], ["dev-0", "a.b"], ["dev-1", "a"]] as const) {
      seedSession(e, { container_id: container, session_id: wrapper });
    }
    seedSession(e, { container_id: "dev-0", session_id: "a", agent_id: "agent1" });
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
  const SILENT = createLogger({ request_id: "req-1", fn: "test", endpoint: "machine" }, () => {});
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
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW, SILENT)).toBe(2);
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
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW, SILENT)).toBe(60);
    seedMark(e, NOW - 30_000);
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW, SILENT)).toBe(2);
    seedMark(e, NOW - 31_000);
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW, SILENT)).toBe(60);
  });

  it("requestIntervalOf は読み取りの障害と読めない行で 60 を返し、理由ごとに違う記録を残す。見ている人がいないときは残さない", async () => {
    const e = setup();
    const lines: string[] = [];
    const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "machine" }, (line) => lines.push(line));
    const logged = () => lines.splice(0).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW, log)).toBe(60);
    seedMark(e, NOW - 31_000);
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW, log)).toBe(60);
    expect(logged()).toEqual([]);
    seedMark(e, NOW - 1_000);
    e.table.seed("local", { pk: `USER#${OWNER}`, sk: "LOCAL_READ", schema_version: 1, version: 1, read_at: "壊れた値" });
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW, log)).toBe(60);
    const unfit = logged();
    expect(unfit).toMatchObject([{ level: "warn", user_id: OWNER }]);
    seedMark(e, NOW - 1_000);
    e.table.failReads(new Error("DynamoDB の障害"));
    expect(await requestIntervalOf(e.deps.db, OWNER, NOW, log)).toBe(60);
    const failed = logged();
    expect(failed).toMatchObject([{ level: "warn", user_id: OWNER, error: "Error" }]);
    expect(failed[0]!["msg"]).not.toBe(unfit[0]!["msg"]);
  });
});

describe("readSessions・readSubagentSessions・readStatuses", () => {

  function seedFour(e: Env) {
    // 3 つのコンテナの 4 本の会話に、チャンクとサブエージェントの会話を付ける
    for (const [container, wrapper] of [["dev-0", "organizer-1"], ["dev-1", "run-1"], ["dev-1", "run-2"], ["dev-2", "run-3"]] as const) {
      seedSession(e, { container_id: container, session_id: wrapper });
      seedChunks(e, [base, base + 1, base + 2], { container_id: container, session_id: wrapper });
      seedSession(e, { container_id: container, session_id: wrapper, agent_id: "agent1", parent_file_id: FILE_A, tool_use_id: "toolu_1" });
      seedChunks(e, [base + 3], { container_id: container, session_id: wrapper, agent_id: "agent1" });
    }
  }

  it("チャンクとサブエージェントの会話があっても本体の 4 件だけが返る", async () => {
    const e = env();
    seedFour(e);
    const rows = await readSessions(e.deps.db, MCH);
    expect(rows.map((r) => `${r.container_id}/${r.session_id}`)).toEqual(["dev-0/organizer-1", "dev-1/run-1", "dev-1/run-2", "dev-2/run-3"]);
    expect(rows.every((r) => r.agent_id === undefined)).toBe(true);
  });

  it("チャンクが 0 件の会話も返り、会話が 0 件なら空", async () => {
    const e = env();
    expect(await readSessions(e.deps.db, MCH)).toEqual([]);
    seedSession(e);
    expect(await readSessions(e.deps.db, MCH)).toHaveLength(1);
  });

  it("索引に残っていて本体から消えた会話は返さず、索引が古くても本体の今の値を返す", async () => {
    const e = env();
    seedSession(e, { name: "new" });
    const key = (session: string) => ({ pk: `MACHINE#${MCH}`, sk: `SESSION#dev-0#${session}`, started_at: "2026-01-01T00:00:00.000Z", container_id: "dev-0" });
    e.table.setIndex("local", "local-sessions", [key("gone"), key("organizer-1")]);
    expect((await readSessions(e.deps.db, MCH)).map((r) => [r.session_id, r.name])).toEqual([["organizer-1", "new"]]);
  });

  // 1 つの読み出しを 1 の時間とみなし、並べて出した読み出しは同じ時刻に終わるとして、応答までの往復の数を数える（本物の時間を待たない）
  const roundTripsOf = async (sessions: number, item: Record<string, unknown>): Promise<{ trips: number; count: number }> => {
    const e = env();
    for (let i = 0; i < sessions; i += 1) {
      seedSession(e, { session_id: `run-${i}` });
      seedChunks(e, [base, base + 1], { session_id: `run-${i}` });
      seedSession(e, { session_id: "run-0", agent_id: `agent${i}` });
    }
    let now = 0;
    const timed = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      const end = now + 1;
      const result = await call(...args);
      now = Math.max(now, end);
      return result;
    };
    const { db } = e.deps;
    const deps = { ...e.deps, db: { ...db, get: timed(db.get), query: timed(db.query), getMany: timed(db.getMany), queryIndex: timed(db.queryIndex), queryNewIndex: timed(db.queryNewIndex) } };
    const result = firstOf(await dispatch(callOf("local_sessions.list", item, human(OWNER)), deps));
    return { trips: now, count: (result["items"] as unknown[]).length };
  };

  it.each([
    ["一覧", {}, 100],
    ["1 つの会話とサブエージェントの会話", { machine_id: MCH, container_id: "dev-0", session_id: "run-0" }, 101],
  ])("local_sessions.list の往復の数は、会話が 1 件でも 100 件でも同じ（%s）", async (_, item, count) => {
    const many = await roundTripsOf(100, item);
    expect(many.count).toBe(count);
    expect(many.trips).toBe((await roundTripsOf(1, item)).trips);
  });

  it("state が active の一覧が受け取る行は、止まった置き場の会話の数によらず、一覧で使わない列（files・commands）も受け取らない（#1901）", async () => {
    const receivedOf = async (ended: number): Promise<{ items: string[]; rows: StoredRow[] }> => {
      const e = env();
      const place = (container_id: string, state: "running" | "stopped") => ({ container_id, container_name: container_id, state, last_seen_at: "2026-12-11T03:00:00.000Z" });
      e.table.seed("local", writeRow(machineCodec, machineOf(OWNER, MCH, { places: [place("dev-1", "running"), place("dev-2", "stopped")], status_keys: { "dev-1#live": NOW, ...Object.fromEntries(Array.from({ length: ended }, (_, i) => [`dev-2#old-${i}`, NOW])) } })));
      const commands = { skills: [{ name: "ndf:release", description: "Release a merged change." }], builtins: [] };
      const seed = (container_id: string, session_id: string) => {
        seedSession(e, { container_id, session_id, commands });
        e.table.seed("local", writeRow(statusCodec, statusOf(container_id, session_id)));
      };
      seed("dev-1", "live");
      for (let i = 0; i < ended; i += 1) seed("dev-2", `old-${i}`);
      const rows: StoredRow[] = [];
      const { db } = e.deps;
      const spy: Db = {
        ...db,
        get: async (...args) => {
          const row = await db.get(...args);
          if (row !== null) rows.push(row);
          return row;
        },
        getMany: async (...args) => {
          const found = await db.getMany(...args);
          rows.push(...found);
          return found;
        },
        query: async (...args) => {
          const page = await db.query(...args);
          rows.push(...page.items);
          return page;
        },
      };
      const result = firstOf(await dispatch(callOf("local_sessions.list", { state: "active" }, human(OWNER)), { ...e.deps, db: spy }));
      return { items: (result["items"] as { session_id: string }[]).map((i) => i.session_id), rows };
    };
    const [none, many] = [await receivedOf(0), await receivedOf(100)];
    expect(many.items).toEqual(["live"]);
    expect(many.rows.length).toBe(none.rows.length);
    expect(many.rows.filter((row) => row["files"] !== undefined || row["commands"] !== undefined)).toEqual([]);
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
    expect((await readSubagentSessions(e.deps.db, MCH, "dev-0", "a", NOW)).rows.map((r) => r.agent_id)).toEqual(["x1"]);
    expect((await readSubagentSessions(e.deps.db, MCH, "dev-0", "a-b", NOW)).rows.map((r) => r.agent_id)).toEqual(["y1"]);
    expect(await readSubagentSessions(e.deps.db, MCH, "dev-0", "a.b", NOW)).toEqual({ rows: [], remaining: 0 });
  });

  it("readSubagentSessions は、その本体のサブエージェントの会話だけを最後のチャンクの新しい順に返し、200 本で切って残りの数を添える", async () => {
    const e = env();
    seedSession(e);
    seedSession(e, { session_id: "other" });
    seedSession(e, { session_id: "other", agent_id: "zz" });
    for (let i = 0; i < 201; i += 1) {
      const agent = `agent${String(i).padStart(3, "0")}`;
      seedSession(e, { agent_id: agent, last_chunk_at: new Date(NOW - i * 1000).toISOString() });
    }
    const { rows, remaining } = await readSubagentSessions(e.deps.db, MCH, "dev-0", "organizer-1", NOW);
    expect(rows).toHaveLength(200);
    expect(remaining).toBe(1);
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
    const { rows, remaining } = await readSubagentSessions(e.deps.db, MCH, "dev-0", "organizer-1", NOW);
    expect(rows.map((r) => r.agent_id)).toEqual(["zz-alive"]);
    expect(remaining).toBe(0);
  });

  it("readSession は本体とサブエージェントの会話の行を読み、無ければ null", async () => {
    const e = env();
    seedSession(e);
    seedSession(e, { agent_id: "agent1" });
    expect((await readSession(e.deps.db, MCH, "dev-0", "organizer-1", null))?.agent_id).toBeUndefined();
    expect((await readSession(e.deps.db, MCH, "dev-0", "organizer-1", "agent1"))?.agent_id).toBe("agent1");
    expect(await readSession(e.deps.db, MCH, "dev-0", "organizer-1", "agent2")).toBeNull();
    expect(await readSession(e.deps.db, MCH, "dev-1", "organizer-1", null)).toBeNull();
  });

  it("readStatuses は渡した会話の行だけを読み、TTL を過ぎた行を除き、<コンテナの ID>#<ラッパーの ID> から行への写像を返す", async () => {
    const e = env();
    e.table.seed("local", writeRow(statusCodec, statusOf("dev-0", "organizer-1")));
    e.table.seed("local", writeRow(statusCodec, statusOf("dev-1", "run-1")));
    e.table.seed("local", writeRow(statusCodec, statusOf("dev-1", "run-2", { expire_at: SEC(NOW) })));
    e.table.seed("local", writeRow(statusCodec, statusOf("dev-1", "run-3")));
    const sessions = [["dev-0", "organizer-1"], ["dev-1", "run-1"], ["dev-1", "run-2"], ["dev-1", "none"]].map(([container_id = "", session_id = ""]) => ({ container_id, session_id }));
    const map = await readStatuses(e.deps.db, MCH, sessions, NOW);
    expect([...map.keys()].sort()).toEqual(["dev-0#organizer-1", "dev-1#run-1"]);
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

  it("続きの会話は前の会話の ID を返し、続きでない会話は null を返す", async () => {
    const e = env();
    e.table.seed("local", writeRow(machineCodec, machineOf(OWNER, MCH)));
    seedSession(e);
    seedSession(e, { session_id: "organizer-2", continues: "organizer-1" });
    expect((await listSessions(e)).items.map((i) => [i.session_id, i["continues"]])).toEqual([["organizer-1", null], ["organizer-2", "organizer-1"]]);
  });

  it("バトラーの会話（role: butler）は人が話す会話でないので、一覧にも、指して読んだ結果にも出さない（#1445）", async () => {
    const e = env();
    e.table.seed("local", writeRow(machineCodec, machineOf(OWNER, MCH)));
    seedSession(e);
    seedSession(e, { session_id: "butler-1", role: "butler" });
    expect((await listSessions(e)).items.map((i) => [i.session_id, i["role"]])).toEqual([["organizer-1", "organizer"]]);
    expect((await listSessions(e, { machine_id: MCH, container_id: "dev-0", session_id: "butler-1" })).items).toEqual([]);
  });

  it("無い項目は null（open_questions は空の配列）で返る", async () => {
    const e = env();
    e.table.seed("local", writeRow(machineCodec, machineOf(OWNER, MCH)));
    seedSession(e);
    const [item] = (await listSessions(e)).items;
    expect(item).toMatchObject({ place: { name: null }, agent_id: null, parent_file_id: null, tool_use_id: null, status: null, status_received_at: null, open_questions: [], state: null, continues: null, ndf_version: null });
  });

  it("使える命令は、1 つの会話を指して読んだ本体の会話にだけ付け、ほかの読み方とサブエージェントの会話は null（#1492）", async () => {
    const e = env();
    e.table.seed("local", writeRow(machineCodec, machineOf(OWNER, MCH)));
    const commands = { skills: [{ name: "ndf:release", description: "Release a merged change." }], builtins: [] };
    seedSession(e, { commands });
    seedSession(e, { agent_id: "agent1", commands });
    seedSession(e, { session_id: "organizer-2" });
    expect((await listSessions(e)).items.map((i) => [i.session_id, i["commands"]])).toEqual([["organizer-1", null], ["organizer-2", null]]);
    const pointed = (await listSessions(e, { machine_id: MCH, container_id: "dev-0", session_id: "organizer-1" })).items;
    expect(pointed.map((i) => [i.agent_id, i["commands"]])).toEqual([[null, commands], ["agent1", null]]);
    // 一覧を送らない版の nd ランタイムの会話は、指して読んでも null
    expect((await listSessions(e, { machine_id: MCH, container_id: "dev-0", session_id: "organizer-2" })).items.map((i) => i["commands"])).toEqual([null]);
  });

  it("サブエージェントの会話を切った残りの数は、指して読んだ先頭の行だけに付く。上限以下なら付けず、委任に見せないセッションの分は数にも出ない（#4025）", async () => {
    const e = env();
    const SESSION = "ses_01890a5d-ac96-774b-bcce-0000000000e1";
    e.table.seed("local", writeRow(machineCodec, machineOf(OWNER, MCH)));
    e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id: MCH, session_id: SESSION, project_id: PRJ, team_id: id("team", 1), repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-000000000031", web: true }, created_at: "2026-12-11T03:00:00.000Z", updated_at: "2026-12-11T03:00:00.000Z" } as never));
    const place = { container_id: SESSION, session_id: "organizer-1" };
    const agents = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => seedSession(e, { ...place, agent_id: `agent${String(from + i).padStart(3, "0")}` }));
    const read = async (principal?: Principal) => (await listSessions(e, { machine_id: MCH, ...place }, principal)).items;
    seedSession(e, place);
    agents(0, 200);
    expect((await read()).filter((i) => "subagents_remaining" in i)).toEqual([]);
    agents(200, 203);
    const items = await read();
    expect([items.length, items[0]?.agent_id, items[0]?.["subagents_remaining"]]).toEqual([201, null, 3]);
    expect(items.slice(1).filter((i) => "subagents_remaining" in i)).toEqual([]);
    expect(await read(delegation(OWNER, { projectIds: [], localMachines: true }))).toEqual([]);
    // 本体の行が期限を過ぎていても、残りの数は失わない
    seedSession(e, { ...place, expire_at: SEC(NOW) });
    const rest = await read();
    expect([rest.length, rest[0]?.["subagents_remaining"]]).toEqual([200, 3]);
  });

  it("会話の NDF のバージョンを行の値のまま返す（#1570）", async () => {
    const e = env();
    e.table.seed("local", writeRow(machineCodec, machineOf(OWNER, MCH)));
    seedSession(e, { ndf_version: "12.4.29" });
    expect((await listSessions(e)).items[0]).toMatchObject({ ndf_version: "12.4.29" });
  });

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
    seedSession(e, { container_id: "dev-1", container_name: "dev-1", session_id: "run-1", role: "conductor" });
    seedSession(e, { container_id: "dev-2", session_id: "run-2", role: "conductor" });
    seedSession(e, { container_id: "dev-9", session_id: "run-9", role: "conductor" });
    seedSession(e, { agent_id: "agent1" });
    e.table.seed("local", writeRow(statusCodec, statusOf("dev-0", "organizer-1")));
    const out = await listSessions(e);
    const byKey = new Map(out.items.map((i) => [keyOf(i), i]));
    expect([...byKey.keys()].sort()).toEqual(["dev-0/organizer-1", "dev-1/run-1", "dev-2/run-2", "dev-9/run-9"]);
    expect(byKey.get("dev-0/organizer-1")).toMatchObject({ place: { name: null }, place_state: "unknown", agent_id: null, parent_file_id: null, tool_use_id: null, status_received_at: "2026-12-11T03:03:10.000Z" });
    expect((byKey.get("dev-0/organizer-1")?.status as { model: { id: string } }).model.id).toBe("claude-sonnet-5-5");
    expect(byKey.get("dev-1/run-1")).toMatchObject({ place: { name: "dev-1" }, place_state: "running", status: null, status_received_at: null });
    expect(byKey.get("dev-2/run-2")).toMatchObject({ place: { name: null }, place_state: "removed" });
    expect(byKey.get("dev-9/run-9")).toMatchObject({ place_state: "unknown" });
    expect(out.next_cursor).toBeNull();
  });

  it.each(["前の形", "状態の行のキーを持たない新しい形"])("state で、置き場の止まっていない会話（active）と止まったか消えた置き場の会話（ended）に分け、省けば両方を返す（#1267。%s）", async (form) => {
    const e = env();
    e.table.seed(
      "local",
      writeRow(machineCodec, machineOf(OWNER, MCH, { places: [
        { container_id: "dev-1", container_name: "dev-1", state: "running", last_seen_at: "2026-12-11T03:00:00.000Z" },
        { container_id: "dev-2", container_name: null, state: "removed", last_seen_at: "2026-12-01T03:00:00.000Z", removed_at: "2026-12-02T00:00:00.000Z" },
        { container_id: "dev-3", container_name: null, state: "stopped", last_seen_at: "2026-12-10T03:00:00.000Z" },
      ], status_keys: { "dev-9#run-9": NOW } })),
    );
    if (form !== "前の形") {
      const key = { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` };
      splitStored(e.table, key);
      const { status_keys: _keys, ...machine } = e.table.row("local", key) as unknown as MachineRow;
      e.table.seed("local", machine as never);
      e.table.seed("local", writeRow(statusCodec, statusOf("dev-9", "run-9")));
    }
    const sesOf = (n: number) => id("ses", n);
    // セッションのコンテナは、マシンが届けた置き場の状態でなくコンテナの状態で分ける
    const containerOf = (n: number, state: string) =>
      writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id: MCH, session_id: sesOf(n), project_id: PRJ, team_id: id("team", 1), repository: "acme/web", branch: null, state, step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: "2026-12-11T03:00:00.000Z", updated_at: "2026-12-11T03:00:00.000Z" } as never);
    for (const [n, state] of [[1, "running"], [2, "stopped"], [3, "failed"], [4, "deleting"]] as const) e.table.seed("local", containerOf(n, state));
    seedSession(e, { container_id: "dev-1", session_id: "run-1" });
    seedSession(e, { container_id: "dev-1", session_id: "run-0" });
    seedSession(e, { container_id: "dev-2", session_id: "run-2" });
    seedSession(e, { container_id: "dev-3", session_id: "run-3" });
    seedSession(e, { container_id: "dev-9", session_id: "run-9" });
    // dev-8 は置き場も会話の状態も届いていない。5 番のセッションは、削除してコンテナの行が無い（#2940）
    seedSession(e, { container_id: "dev-8", session_id: "run-8" });
    for (const n of [1, 2, 3, 4, 5]) seedSession(e, { container_id: sesOf(n), session_id: `org-${n}` });
    const keys = async (item: Record<string, unknown>) => (await listSessions(e, item)).items.map(keyOf).sort();
    expect(await keys({ state: "active" })).toEqual(["dev-1/run-0", "dev-1/run-1", "dev-9/run-9", `${sesOf(1)}/org-1`].sort());
    expect(await keys({ state: "ended" })).toEqual(["dev-2/run-2", "dev-3/run-3", "dev-8/run-8", `${sesOf(2)}/org-2`, `${sesOf(3)}/org-3`, `${sesOf(4)}/org-4`, `${sesOf(5)}/org-5`].sort());
    expect(await keys({})).toHaveLength(11);
    expect(await keys({ state: "active", machine_id: MCH, container_id: "dev-3", session_id: "run-3" })).toEqual([]);
    // 置き場だけを指すと、その置き場の会話の本体を返す（#3577）
    expect(await keys({ state: "active", machine_id: MCH, container_id: "dev-1" })).toEqual(["dev-1/run-0", "dev-1/run-1"]);
    expect(await keys({ state: "active", machine_id: MCH, container_id: "dev-3" })).toEqual([]);
    expect(firstOf(await dispatch(callOf("local_sessions.list", { state: "stopped" }, human(OWNER)), e.deps))).toMatchObject({ ok: false, status: 400 });
  });

  // 0.2 台までの nd ランタイムが届けた PC のシェルの会話の行は、期限で消えるまで残る
  it("期限の前の PC の会話があっても一覧に出さず、1 件を指す読み出しは受けない。行は消さない（#744）", async () => {
    const e = env();
    const pc = { container_id: "host", session_id: "pc-1" };
    seedSession(e);
    seedSession(e, pc);
    seedChunks(e, [base], pc);
    e.table.seed("local", writeRow(statusCodec, statusOf("host", "pc-1")));
    expect((await listSessions(e)).items.map((i) => `${i.container_id}/${i.session_id}`)).toEqual(["dev-0/organizer-1"]);
    for (const operation of ["local_sessions.list", "local_messages.list"]) {
      expect(firstOf(await dispatch(callOf(operation, { machine_id: MCH, ...pc }, human(OWNER)), e.deps))).toMatchObject({ ok: false, status: 400 });
    }
    expect(e.table.rows("local").filter((row) => row["container_id"] === "host")).toHaveLength(3);
  });

  it("状態の行が TTL を過ぎていれば status は null", async () => {
    const e = env();
    seedSession(e);
    e.table.seed("local", writeRow(statusCodec, statusOf("dev-0", "organizer-1", { expire_at: SEC(NOW) })));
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
    e.table.seed("local", writeRow(statusCodec, statusOf("dev-0", "organizer-1")));
    const out = await listSessions(e, { container_id: "dev-0", session_id: "organizer-1" });
    expect(out.items.map(keyOf)).toEqual(["dev-0/organizer-1", "dev-0/organizer-1#agent1"]);
    expect(out.items[1]).toMatchObject({ agent_id: "agent1", parent_file_id: FILE_A, tool_use_id: "toolu_1", status: null, status_received_at: null });
    expect(out.items[0]?.status).not.toBeNull();
  });

  it("サブエージェントの会話が 201 本あれば、本体と 200 本が返る", async () => {
    const e = env();
    seedSession(e);
    for (let i = 0; i < 201; i += 1) seedSession(e, { agent_id: `agent${String(i).padStart(3, "0")}` });
    const out = await listSessions(e, { container_id: "dev-0", session_id: "organizer-1" });
    expect(out.items).toHaveLength(201);
  });

  it("ほかの人のログイン・フラグの無い委任・オーガナイザー専用の委任には何も出さない（I30）", async () => {
    const e = env();
    seedSession(e);
    e.table.seed("local", writeRow(statusCodec, statusOf("dev-0", "organizer-1")));
    const organizerOnly = Object.assign(delegation(OWNER, { projectIds: [PRJ], localMachines: true }), { organizerOnly: true });
    for (const principal of [human(OTHER), delegation(OWNER, { projectIds: [PRJ] }), delegation(OTHER, { projectIds: [], localMachines: true }), organizerOnly]) {
      expect((await listSessions(e, {}, principal)).items).toEqual([]);
    }
    expect((await listSessions(e, {}, delegation(OWNER, { projectIds: [], localMachines: true }))).items).toHaveLength(1);
  });

  it("会話と状態の行の読み取りの障害で応答が 503 になる（空の一覧にしない）", async () => {
    const e = env();
    seedSession(e);
    e.failQueries.error = new Error("DynamoDB の障害");
    expect((await dispatch(callOf("local_sessions.list", {}, human(OWNER)), e.deps)).kind).toBe("problem");
  });
});

describe("localTargetOf", () => {
  it("手元の会話・手元の入力・セッションのコンテナとキューと実行の会話とエディター・使用するチーム・同時実行の上限・再開用のコピーの切り替えの操作の対象を none にし、ほかの操作は null", () => {
    const targets = OPERATIONS.flatMap((op) => {
      const target = localTargetOf(op);
      return target === null ? [] : [[op.name, target] as const];
    });
    expect(targets).toEqual(["machine_teams.update", "machine_concurrency.update", "machine_session_carry.update", "local_sessions.list", "local_messages.list", "change_marks.get", "local_inputs.list", "local_inputs.create", "local_input_images.create", "local_inputs.withdraw", "local_inputs.interrupt", "session_containers.list", "session_queues.list", "session_own_issues.get", "run_talk_messages.list", "session_handoffs.list", "session_containers.create", "session_containers.stop", "session_containers.resume", "session_containers.restart", "session_containers.pause", "session_containers.unpause", "session_containers.delete", "session_runs.continue", "session_runs.dismiss", "session_queue_items.dismiss", "session_queue_order.update", "session_queue_issues.add", "session_context_extensions.answer", "consultations.create", "consultations.push", "consultations.hand", "consultation_diffs.list", "session_editors.open", "session_editors.close", "session_editors.extend", "session_terminals.open", "session_terminals.close", "acceptance_tests.list", "acceptance_tests.start", "local_envs.list", "local_envs.open", "local_envs.start", "local_envs.stop", "local_envs.serve", "local_envs.remove", "machine_status.open", "machine_status.close", "machine_status.read", "browser_connections.list", "browser_connections.get_session", "browser_connections.open", "browser_connections.choose", "browser_connections.extend", "browser_connections.close", "github_requests.list", "github_requests.answer", "github_requests.dismiss", "session_messages.list", "session_messages.dismiss", "ndf_auths.get", "ndf_auths.delete", "ndf_auths.update", "ndf_auth_logins.create", "ndf_auth_logins.code", "ndf_auth_logins.cancel", "dev_containers.list", "dev_containers.update", "ndf_settings.list", "ndf_setting_changes.get", "ndf_setting_changes.create", "ndf_setting_changes.withdraw", "session_secrets.give", "secret_scans.list", "secret_scans.create", "secret_transfers.list", "secret_transfers.create", "secret_checks.list", "secret_checks.create", "setting_plans.list", "setting_plans.apply", "setting_plans.import", "setting_changes.list", "setting_changes.revert", "development_confirmations.list"].map((name) => [name, { kind: "none" }]));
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

// ---- チャンクの受け取り（エンドポイント machine の machine.local_messages.create） ----

const DAY = 86_400_000;
const hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const filler = (n: number, seed = 0): Uint8Array<ArrayBuffer> => Uint8Array.from({ length: n }, (_, i) => 32 + ((i * 7 + seed) % 90));

describe("judgeStorage・addStoredBytes", () => {
  const NOW = Date.parse("2026-12-11T03:04:05.000Z");
  const day = (offset: number) => new Date(NOW - offset * DAY).toISOString().slice(0, 10);

  it("上限より下なら受け、上限ちょうどで拒む", () => {
    expect(judgeStorage({ [day(0)]: 99 }, NOW, 100)).toEqual({ ok: true });
    expect(judgeStorage({ [day(0)]: 100 }, NOW, 100).ok).toBe(false);
  });

  it("上限の 1 バイト手前なら、1 MB の要求も受ける（この要求で超える分も受ける）", () => {
    expect(judgeStorage({ [day(3)]: 1_073_741_823 }, NOW, 1_073_741_824)).toEqual({ ok: true });
  });

  it("Retry-After は次の UTC の 0 時までの秒。0 時の 1 秒前なら 1", () => {
    const before = Date.parse("2026-12-11T23:59:59.000Z");
    expect(judgeStorage({ "2026-12-11": 10 }, before, 10)).toEqual({ ok: false, retryAfterSeconds: 1 });
    expect(judgeStorage({ [day(0)]: 10 }, NOW, 10)).toEqual({ ok: false, retryAfterSeconds: Math.ceil((Date.parse("2026-12-12T00:00:00.000Z") - NOW) / 1000) });
  });

  it("今日の箱に足し、窓の外の箱を落とす。空の写像からも足せる", () => {
    expect(addStoredBytes({ [day(0)]: 5, [day(29)]: 7, [day(30)]: 9 }, 10, NOW)).toEqual({ [day(0)]: 15, [day(29)]: 7 });
    expect(addStoredBytes(undefined, 3, NOW)).toEqual({ [day(0)]: 3 });
  });
});

describe("judgeOffset", () => {
  const file = (nextOffset: number, last?: { offset: number; length: number; sha256: string }) => ({ next_offset: nextOffset, ...(last === undefined ? {} : { last }), last_at: "2026-12-11T03:00:00.000Z" });
  const tail = filler(4096);
  const env = (offset: number, length: number, sha256: string, prev: string) => ({ offset, length, sha256, prev_tail_sha256: prev });
  const S = "a".repeat(64);

  it("行に無い ID は offset によらず受ける（0 からと、行から落とした ID の続き）", () => {
    expect(judgeOffset(undefined, new Uint8Array(), env(0, 10, S, ""), false)).toEqual({ kind: "accept" });
    expect(judgeOffset(undefined, new Uint8Array(), env(9000, 10, S, "b".repeat(64)), false)).toEqual({ kind: "accept" });
  });

  it("次のオフセットで要約値が合えば受け、違えば changed", () => {
    expect(judgeOffset(file(5000), tail, env(5000, 10, S, hex(tail)), false)).toEqual({ kind: "accept" });
    expect(judgeOffset(file(5000), tail, env(5000, 10, S, "c".repeat(64)), false)).toEqual({ kind: "changed", expectedOffset: 5000 });
  });

  it("tail が min(次のオフセット, 4096) に足りなければ照合せずに受ける", () => {
    expect(judgeOffset(file(5000), filler(100), env(5000, 10, S, "c".repeat(64)), false)).toEqual({ kind: "accept" });
    // 次のオフセットが 4096 より小さいときは、その長さがそろえば照合する
    const short = filler(100);
    expect(judgeOffset(file(100), short, env(100, 10, S, hex(short)), false)).toEqual({ kind: "accept" });
    expect(judgeOffset(file(100), short, env(100, 10, S, "c".repeat(64)), false)).toEqual({ kind: "changed", expectedOffset: 100 });
  });

  it("前で最後のチャンクと同じなら duplicate、違えば gap。後ろなら gap", () => {
    const last = { offset: 4000, length: 1000, sha256: S };
    expect(judgeOffset(file(5000, last), tail, env(4000, 1000, S, "d".repeat(64)), false)).toEqual({ kind: "duplicate", nextOffset: 5000 });
    expect(judgeOffset(file(5000, last), tail, env(4000, 999, S, "d".repeat(64)), false)).toEqual({ kind: "gap", expectedOffset: 5000 });
    expect(judgeOffset(file(5000, last), tail, env(3000, 1000, S, "d".repeat(64)), false)).toEqual({ kind: "gap", expectedOffset: 5000 });
    expect(judgeOffset(file(5000, last), tail, env(6000, 10, S, "d".repeat(64)), false)).toEqual({ kind: "gap", expectedOffset: 5000 });
  });

  it("欠落範囲のマーカーは次のオフセットなら照合せずに受け、違えば位置の照合をする", () => {
    expect(judgeOffset(file(5000), tail, env(5000, 300, "", "e".repeat(64)), true)).toEqual({ kind: "accept" });
    expect(judgeOffset(file(5000), tail, env(7000, 300, "", "e".repeat(64)), true)).toEqual({ kind: "gap", expectedOffset: 5000 });
  });
});

const CHUNK_PATH = "/v1/machine/local_messages/create";
const RETENTION_S = 30 * 86_400;
type Ses = { container_id: string; session_id: string; role: "organizer" | "conductor"; agent_id?: string; parent_file_id?: string; tool_use_id?: string };
const MAIN: Ses = { container_id: "dev-0", session_id: "organizer-1", role: "organizer" };
const DEV_A: Ses = { container_id: "dev-a", session_id: "organizer-2", role: "organizer" };
const DEV_B: Ses = { container_id: "dev-b", session_id: "conductor-1", role: "conductor" };
const DEV_B2: Ses = { container_id: "dev-b", session_id: "organizer-3", role: "organizer" };
const FILE = (n: number, gen = 0) => `${n.toString(16).padStart(16, "0")}-${gen}`;

// 会話ログの [from, to) を切り出したチャンク。prev_tail_sha256 は from の直前の 4,096 バイトの SHA-256
function sliceChunk(ses: Ses, fileId: string, content: Uint8Array, from: number, to: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  const body = content.slice(from, to);
  return {
    ...ses,
    file_id: fileId,
    offset: from,
    length: body.length,
    sha256: hex(body),
    prev_tail_sha256: from === 0 ? "" : hex(content.slice(Math.max(0, from - 4096), from)),
    read_at: "2026-12-11T03:04:00.000Z",
    body: Buffer.from(body).toString("base64"),
    ...over,
  };
}

function gapOf(ses: Ses, fileId: string, content: Uint8Array, from: number, length: number, reason: "missing" | "paused" = "missing"): Record<string, unknown> {
  return { ...ses, file_id: fileId, offset: from, length, sha256: "", prev_tail_sha256: from === 0 ? "" : hex(content.slice(Math.max(0, from - 4096), from)), read_at: "2026-12-11T03:04:00.000Z", gap: true, gap_reason: reason };
}

type StepResponse = { status: number; body: Record<string, unknown>; headers: Record<string, string> };
type Session = { e: mh.Env; step: (path: string, body: unknown) => Promise<StepResponse>; post: (body: unknown) => Promise<StepResponse>; heartbeat: (body: Record<string, unknown>) => Promise<number> };

// 登録を済ませ、token とサーバーの nonce を引き継いで要求を送る道具
async function online(over: Parameters<typeof mh.newEnv>[0] = {}): Promise<Session> {
  const e = await mh.newEnv(over);
  const first = await mh.register(e);
  let token = first.token;
  let nonce = first.nonce;
  const step = async (path: string, body: unknown) => {
    const response = await mh.send(e, { path, token, nonce, body });
    const next = mh.serverNonceOf(response);
    if (next !== "") nonce = next;
    const parsed = mh.bodyOf(response);
    if (typeof parsed["token"] === "string") token = parsed["token"];
    return { status: response.statusCode, body: parsed, headers: response.headers };
  };
  return { e, step, post: (body) => step(CHUNK_PATH, body), heartbeat: async (body) => (await step(mh.HEARTBEAT_PATH, mh.heartbeatBody(body))).status };
}

const sessionRow = (e: mh.Env, ses: Ses) => mh.conversationOf(e.table, `SESSION#${ses.container_id}#${ses.session_id}${ses.agent_id === undefined ? "" : `#SUB#${ses.agent_id}`}`) as LocalSessionRow | undefined;
const tailRowOf = (e: mh.Env, ses: Ses, fileId: string) => e.table.row("local", { pk: `MACHINE#${mh.MCH}`, sk: `TAIL#${ses.container_id}#${ses.session_id}#${fileId}` }) as Record<string, unknown> | undefined;
const chunkRows = (e: mh.Env, ses?: Ses) =>
  e.table
    .rows("local")
    .filter((row) => String(row["sk"]).includes("#CHUNK#") && (ses === undefined || String(row["sk"]).startsWith(`SESSION#${ses.container_id}#${ses.session_id}#${ses.agent_id === undefined ? "CHUNK" : `SUB#${ses.agent_id}#CHUNK`}`))) as Record<string, unknown>[];
const results = (body: Record<string, unknown>) => body["results"] as Record<string, unknown>[];

describe("messagesCreate（チャンクの受け取り）", () => {
  it("3 つのコンテナの 4 本の会話をまとめた要求で、4 つとも stored になり、コンテナの ID のキーに行ができる（conductor も）", async () => {
    const s = await online();
    const content = utf8('{"type":"user","message":"hello"}\n');
    const response = await s.post({ chunks: [MAIN, DEV_A, DEV_B, DEV_B2].map((ses, i) => sliceChunk(ses, FILE(i + 1), content, 0, content.length)) });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ results: [0, 1, 2, 3].map(() => ({ result: "stored", next_offset: content.length })), inputs: [], request_interval_seconds: 60 });
    for (const [i, ses] of [MAIN, DEV_A, DEV_B, DEV_B2].entries()) {
      expect(sessionRow(s.e, ses)).toMatchObject({ container_id: ses.container_id, role: ses.role, files: { [FILE(i + 1)]: { next_offset: content.length } } });
      expect(chunkRows(s.e, ses)).toHaveLength(1);
    }
    expect(sessionRow(s.e, DEV_B)?.role).toBe("conductor");
  });

  it("手元の会話の行が無いときの最初のチャンクで、マシンのパーティションに行ができ、連番が受けた時刻のミリ秒になる", async () => {
    const s = await online();
    const content = utf8("first line\n");
    const response = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, content.length)] });
    expect(results(response.body)).toEqual([{ result: "stored", next_offset: content.length }]);
    const row = sessionRow(s.e, MAIN);
    expect(row).toMatchObject({ machine_id: mh.MCH, session_id: "organizer-1", next_seq: mh.NOW + 1, last_chunk_at: new Date(mh.NOW).toISOString(), expire_at: Math.floor(mh.NOW / 1000) + RETENTION_S });
    expect(chunkRows(s.e, MAIN)[0]).toMatchObject({ seq: mh.NOW, sk: `SESSION#dev-0#organizer-1#CHUNK#${String(mh.NOW).padStart(16, "0")}` });
  });

  it("保存した本文が送ったバイト列と同じ（秘密の形の文字列・ツールの結果・思考・UTF-8 の文字の途中で切れたバイト列）。チャンクの行に本文から作った値が無い", async () => {
    const s = await online();
    const text = utf8(
      [
        '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"考え中"}]}}',
        '{"type":"user","message":{"content":[{"type":"tool_result","content":"AKIAIOSFODNN7EXAMPLE token=ghp_example0000000000000000000000000000"}]}}',
        '{"type":"user","message":"日本語の発言"}',
      ].join("\n"),
    );
    // 最後の「言」の途中（3 バイトの 1 バイト目の後）で切る
    const cut = text.length - '"}'.length - 2;
    const response = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), text, 0, cut)] });
    expect(results(response.body)[0]).toEqual({ result: "stored", next_offset: cut });
    const row = chunkRows(s.e, MAIN)[0] ?? {};
    expect(Buffer.from(row["body"] as Uint8Array).equals(Buffer.from(text.slice(0, cut)))).toBe(true);
    expect(Object.keys(row).sort()).toEqual(
      ["pk", "sk", "schema_version", "incarnation", "machine_id", "container_id", "session_id", "seq", "file_id", "offset", "length", "sha256", "read_at", "received_at", "gap", "body", "expire_at"].sort(),
    );
    // 続きのチャンクも、切れたバイトから同じに受ける
    const rest = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), text, cut, text.length)] });
    expect(results(rest.body)[0]).toEqual({ result: "stored", next_offset: text.length });
  });

  it("同じチャンクの 2 回目は duplicate で、行も量も増えない", async () => {
    const s = await online();
    const content = filler(5000);
    const chunk = sliceChunk(MAIN, FILE(1), content, 0, 5000);
    await s.post({ chunks: [chunk] });
    const daysBefore = mh.machineRowNow(s.e)?.["stored_bytes_by_day"];
    const again = await s.post({ chunks: [chunk] });
    expect(again.status).toBe(200);
    expect(results(again.body)).toEqual([{ result: "duplicate", next_offset: 5000 }]);
    expect(chunkRows(s.e, MAIN)).toHaveLength(1);
    expect(mh.machineRowNow(s.e)?.["stored_bytes_by_day"]).toEqual(daysBefore);
    expect(daysBefore).toEqual({ "2026-12-11": 5000 });
  });

  it("1 つのチャンクの位置が合わなくても、そのチャンクだけが offset_gap で、ほかは stored", async () => {
    const s = await online();
    const content = filler(3000);
    await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 1000)] });
    const response = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 1500, 2000), sliceChunk(DEV_A, FILE(2), content, 0, 500)] });
    expect(results(response.body)).toEqual([
      { result: "offset_gap", expected_offset: 1000 },
      { result: "stored", next_offset: 500 },
    ]);
    // 前で、最後のチャンクと違うチャンクも offset_gap
    const earlier = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 900)] });
    expect(results(earlier.body)).toEqual([{ result: "offset_gap", expected_offset: 1000 }]);
    expect(chunkRows(s.e, MAIN)).toHaveLength(1);
  });

  it("prev_tail_sha256 が違えば log_changed で、書かない", async () => {
    const s = await online();
    const content = filler(6000);
    await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 5000)] });
    const response = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 5000, 6000, { prev_tail_sha256: "f".repeat(64) })] });
    expect(results(response.body)).toEqual([{ result: "log_changed", expected_offset: 5000 }]);
    expect(chunkRows(s.e, MAIN)).toHaveLength(1);
  });

  it("4,096 バイトより短いチャンクが続いても、続く本文は照合を通り、直前の 4 KB が違えば log_changed。末尾の行は書かない", async () => {
    const s = await online();
    const content = filler(10_000, 3);
    let at = 0;
    for (const size of [1000, 1500, 700, 3000, 2500]) {
      const response = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, at, at + size)] });
      expect(results(response.body)[0]).toEqual({ result: "stored", next_offset: at + size });
      at += size;
      const changed = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, at, at + 10, { prev_tail_sha256: "f".repeat(64) })] });
      expect(results(changed.body)[0]).toEqual({ result: "log_changed", expected_offset: at });
    }
    expect(tailRowOf(s.e, MAIN, FILE(1))).toBeUndefined();
  });

  it("別の会話ログの本文が間に 20 行入っても、元の会話ログの直前の 4 KB で照合する", async () => {
    const s = await online();
    const content = filler(10_000, 3);
    await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 3000)] });
    await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 3000, 5000)] });
    for (let n = 0; n < 20; n += 1) await s.post({ chunks: [sliceChunk(MAIN, FILE(2), content, n * 10, n * 10 + 10)] });
    const changed = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 5000, 6000, { prev_tail_sha256: "f".repeat(64) })] });
    expect(results(changed.body)[0]).toEqual({ result: "log_changed", expected_offset: 5000 });
    expect(results((await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 5000, 6000)] })).body)[0]).toEqual({ result: "stored", next_offset: 6000 });
  });

  it("前の版が書いた末尾の行は、次に本文を受けるときに消し、古い末尾では照らさない", async () => {
    const s = await online();
    const content = filler(10_000, 3);
    await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 5000)] });
    s.e.table.seed("local", writeRow(tailCodec, { schema_version: 1, version: 1, incarnation: mh.INCARNATION, machine_id: mh.MCH, container_id: MAIN.container_id, session_id: MAIN.session_id, file_id: FILE(1), tail: filler(10), tail_since: new Date(mh.NOW).toISOString(), expire_at: Math.floor(mh.NOW / 1000) + 86_400 }));
    expect(results((await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 5000, 6000)] })).body)[0]).toEqual({ result: "stored", next_offset: 6000 });
    expect(tailRowOf(s.e, MAIN, FILE(1))).toBeUndefined();
  });

  it("256 KB ちょうどのチャンクを受ける", async () => {
    const s = await online();
    const content = filler(262_144);
    const response = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 262_144)] });
    expect(results(response.body)[0]).toEqual({ result: "stored", next_offset: 262_144 });
  });

  it("欠落範囲のマーカーで本文の無い行ができて位置が進み gap_reason が残る。その後は末尾の 4 KB がそろうまで照合しない", async () => {
    const s = await online();
    const content = filler(20_000);
    await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 5000)] });
    const gap = await s.post({ chunks: [gapOf(MAIN, FILE(1), content, 5000, 3000, "paused")] });
    expect(results(gap.body)).toEqual([{ result: "stored", next_offset: 8000 }]);
    const marker = chunkRows(s.e, MAIN)[1] ?? {};
    expect(marker).toMatchObject({ gap: true, gap_reason: "paused", offset: 5000, length: 3000, sha256: "" });
    expect(marker["body"]).toBeUndefined();
    expect(sessionRow(s.e, MAIN)?.files[FILE(1)]?.next_offset).toBe(8000);
    // 量は増えない
    expect(mh.machineRowNow(s.e)?.["stored_bytes_by_day"]).toEqual({ "2026-12-11": 5000 });
    // 照合しない（要約値が違っても受ける）。2,000 バイトでは 4 KB にそろわない
    const loose = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 8000, 10_000, { prev_tail_sha256: "f".repeat(64) })] });
    expect(results(loose.body)[0]).toEqual({ result: "stored", next_offset: 10_000 });
    const loose2 = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 10_000, 13_000, { prev_tail_sha256: "f".repeat(64) })] });
    expect(results(loose2.body)[0]).toEqual({ result: "stored", next_offset: 13_000 });
    // 4 KB にそろった後は照合する
    const strict = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 13_000, 14_000, { prev_tail_sha256: "f".repeat(64) })] });
    expect(results(strict.body)[0]).toEqual({ result: "log_changed", expected_offset: 13_000 });
    const ok = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 13_000, 14_000)] });
    expect(results(ok.body)[0]).toEqual({ result: "stored", next_offset: 14_000 });
  });

  it("33 個目の ID で最も古い ID が落ち、新しい ID を受ける", async () => {
    const s = await online();
    const content = filler(100);
    for (let i = 0; i < 32; i += 1) {
      s.e.clock.ms = mh.NOW + i * 1000;
      const response = await s.post({ chunks: [sliceChunk(MAIN, FILE(i + 1), content, 0, 100)] });
      expect(results(response.body)[0]?.["result"]).toBe("stored");
    }
    expect(Object.keys(sessionRow(s.e, MAIN)?.files ?? {})).toHaveLength(32);
    s.e.clock.ms = mh.NOW + 40_000;
    const response = await s.post({ chunks: [sliceChunk(MAIN, FILE(33), content, 0, 100)] });
    expect(results(response.body)[0]?.["result"]).toBe("stored");
    const files = sessionRow(s.e, MAIN)?.files ?? {};
    expect(Object.keys(files)).toHaveLength(32);
    expect(files[FILE(1)]).toBeUndefined();
    expect(files[FILE(33)]).toBeDefined();
  });

  it("最後に受けてから 30 日ちょうどの ID は残り、過ぎた ID は次のチャンクで落ち、その続きを照合せずに受けてから、4 KB がそろって照合する", async () => {
    const s = await online();
    const content = filler(20_000);
    await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 5000)] });
    // 別の会話ログの ID のチャンクで、手元の会話の行の TTL を延ばしておく
    s.e.clock.ms = mh.NOW + 10 * DAY;
    await s.post({ chunks: [sliceChunk(MAIN, FILE(3), content, 0, 50)] });
    s.e.clock.ms = mh.NOW + 30 * DAY;
    await s.post({ chunks: [sliceChunk(MAIN, FILE(3), content, 50, 100)] });
    expect(sessionRow(s.e, MAIN)?.files[FILE(1)]).toBeDefined();
    s.e.clock.ms = mh.NOW + 30 * DAY + 1;
    await s.post({ chunks: [sliceChunk(MAIN, FILE(3), content, 100, 200)] });
    expect(sessionRow(s.e, MAIN)?.files[FILE(1)]).toBeUndefined();
    expect(tailRowOf(s.e, MAIN, FILE(1))).toBeUndefined();
    // 落とした ID の続きは、行に無い ID として受ける（要約値を照合しない）
    const cont = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 5000, 6000, { prev_tail_sha256: "f".repeat(64) })] });
    expect(results(cont.body)[0]).toEqual({ result: "stored", next_offset: 6000 });
    const cont2 = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 6000, 9500, { prev_tail_sha256: "f".repeat(64) })] });
    expect(results(cont2.body)[0]).toEqual({ result: "stored", next_offset: 9500 });
    const strict = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 9500, 9600, { prev_tail_sha256: "f".repeat(64) })] });
    expect(results(strict.body)[0]).toEqual({ result: "log_changed", expected_offset: 9500 });
  });

  it("4 KB を受けた 20 日後と 40 日後に 100 バイトずつ足すと、20 日後は照合し、40 日後は期限を過ぎた本文で照合せずに受ける", async () => {
    const s = await online();
    const content = filler(5000);
    await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 4096)] });
    s.e.clock.ms = mh.NOW + 20 * DAY;
    const strict = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 4096, 4196, { prev_tail_sha256: "f".repeat(64) })] });
    expect(results(strict.body)[0]).toEqual({ result: "log_changed", expected_offset: 4096 });
    await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 4096, 4196)] });
    expect(sessionRow(s.e, MAIN)?.expire_at).toBe(Math.floor((mh.NOW + 20 * DAY) / 1000) + RETENTION_S);
    // 40 日後には初めの本文の行が TTL を過ぎている（消えていなくても無いものとして扱い、照合せずに受ける）
    s.e.clock.ms = mh.NOW + 40 * DAY;
    const late = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 4196, 4296, { prev_tail_sha256: "f".repeat(64) })] });
    expect(results(late.body)[0]).toEqual({ result: "stored", next_offset: 4296 });
  });

  it("1 日目に会話ログ A、29 日目に B を受けると、手元の会話の行は残り、B の最後のチャンクの送り直しは duplicate", async () => {
    const s = await online();
    const content = filler(5000);
    await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 4096)] });
    s.e.clock.ms = mh.NOW + 28 * DAY;
    const b = sliceChunk(MAIN, FILE(2), content, 0, 4096);
    await s.post({ chunks: [b] });
    expect(sessionRow(s.e, MAIN)?.expire_at).toBe(Math.floor((mh.NOW + 28 * DAY) / 1000) + RETENTION_S);
    s.e.clock.ms = mh.NOW + 31 * DAY;
    const again = await s.post({ chunks: [b] });
    expect(results(again.body)).toEqual([{ result: "duplicate", next_offset: 4096 }]);
  });

  it("別の会話ログの ID で会話の行が残っていても、30 日を過ぎた ID 自身の最後のチャンクの再送を最初に受けると、duplicate にせず本文を保存する", async () => {
    const s = await online();
    const content = filler(5000);
    const a = sliceChunk(MAIN, FILE(1), content, 0, 4096);
    await s.post({ chunks: [a] });
    s.e.clock.ms = mh.NOW + 20 * DAY;
    await s.post({ chunks: [sliceChunk(MAIN, FILE(2), content, 0, 100)] });
    // 掃除する別 ID のチャンクを挟まずに、期限切れの ID の再送を最初に受ける
    s.e.clock.ms = mh.NOW + 30 * DAY + 1;
    expect(sessionRow(s.e, MAIN)?.files[FILE(1)]).toBeDefined();
    const before = chunkRows(s.e, MAIN).length;
    const again = await s.post({ chunks: [a] });
    expect(results(again.body)).toEqual([{ result: "stored", next_offset: 4096 }]);
    expect(chunkRows(s.e, MAIN)).toHaveLength(before + 1);
    expect(sessionRow(s.e, MAIN)?.files[FILE(1)]).toMatchObject({ next_offset: 4096, last_at: new Date(mh.NOW + 30 * DAY + 1).toISOString() });
  });

  it("同じ手元の会話のチャンクが 2 つの要求と、17 個の要求は 400 で、何も書かない", async () => {
    const s = await online();
    const content = filler(200);
    const twice = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 100), sliceChunk(MAIN, FILE(2), content, 0, 100)] });
    expect(twice.status).toBe(400);
    const many = await s.post({ chunks: Array.from({ length: 17 }, (_, i) => sliceChunk({ ...MAIN, session_id: `organizer-${i + 10}` }, FILE(1), content, 0, 10)) });
    expect(many.status).toBe(400);
    expect(chunkRows(s.e)).toHaveLength(0);
  });

  it("長さか SHA-256 がメタデータと違えば、要求の全体が 400 で、ほかのチャンクも書かない", async () => {
    const s = await online();
    const content = filler(200);
    const badSha = await s.post({ chunks: [sliceChunk(DEV_A, FILE(2), content, 0, 100), sliceChunk(MAIN, FILE(1), content, 0, 100, { sha256: "0".repeat(64) })] });
    expect(badSha.status).toBe(400);
    const badLength = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 100, { length: 99 })] });
    expect(badLength.status).toBe(400);
    expect(chunkRows(s.e)).toHaveLength(0);
    expect(sessionRow(s.e, DEV_A)).toBeUndefined();
  });

  it("トランザクションの項目が 100 個を超える手前で、残りのチャンクが deferred になり、その行は書かれない", async () => {
    const s = await online();
    const sessions = [MAIN, DEV_A, DEV_B];
    const old = new Date(mh.NOW - 31 * DAY).toISOString();
    // 3 本の会話それぞれに、30 日を過ぎた 32 個の ID と末尾の行を置く（次のチャンクで 32 個の末尾の行を消す）
    for (const ses of sessions) {
      const files = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [FILE(100 + i), { next_offset: 10, last_at: old }]));
      s.e.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: mh.INCARNATION, machine_id: mh.MCH, ...ses, name: "", started_at: old, files, next_seq: 1, expire_at: Math.floor(mh.NOW / 1000) + 86_400 }));
      for (let i = 0; i < 32; i += 1) {
        s.e.table.seed("local", writeRow(tailCodec, { schema_version: 1, version: 1, incarnation: mh.INCARNATION, machine_id: mh.MCH, container_id: ses.container_id, session_id: ses.session_id, file_id: FILE(100 + i), tail: filler(10), tail_since: old, expire_at: Math.floor(mh.NOW / 1000) + 86_400 }));
      }
    }
    const content = filler(100);
    const response = await s.post({ chunks: [...sessions.map((ses) => sliceChunk(ses, FILE(1), content, 0, 100)), sliceChunk(DEV_B2, FILE(1), content, 0, 100)] });
    expect(response.status).toBe(200);
    expect(results(response.body)).toEqual([{ result: "stored", next_offset: 100 }, { result: "stored", next_offset: 100 }, { result: "deferred" }, { result: "deferred" }]);
    expect(chunkRows(s.e, DEV_B)).toHaveLength(0);
    expect(chunkRows(s.e, DEV_B2)).toHaveLength(0);
    expect(chunkRows(s.e, MAIN)).toHaveLength(1);
    expect(s.e.table.transactions.at(-1)?.length).toBeLessThanOrEqual(100);
  });

  it("照合の後に登録の解除を挟むと、チャンクの行も手元の会話の行も書かれず 401 machine_deleted", async () => {
    const s = await online();
    s.e.afterMachineRead = () => mh.changeMachine(s.e, { state: "deleted", deleted_at: new Date(mh.NOW).toISOString() });
    const content = filler(100);
    const response = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 100)] });
    expect(response.status).toBe(401);
    expect(response.body["reason"]).toBe("machine_deleted");
    expect(chunkRows(s.e)).toHaveLength(0);
    expect(sessionRow(s.e, MAIN)).toBeUndefined();
  });

  it("書き込みの途中の障害で 503 になり、送り直しで重ならない", async () => {
    const s = await online();
    const content = filler(100);
    const chunk = sliceChunk(MAIN, FILE(1), content, 0, 100);
    s.e.table.failNext("unavailable");
    const failed = await s.post({ chunks: [chunk] });
    expect(failed.status).toBe(503);
    expect(chunkRows(s.e)).toHaveLength(0);
    const retried = await s.post({ chunks: [chunk] });
    expect(results(retried.body)).toEqual([{ result: "stored", next_offset: 100 }]);
    const third = await s.post({ chunks: [chunk] });
    expect(results(third.body)).toEqual([{ result: "duplicate", next_offset: 100 }]);
    expect(chunkRows(s.e)).toHaveLength(1);
  });

  it("サブエージェントの会話の最初のチャンクで agent_id を持つ行が本体と別にでき、本体の行の files が変わらない。tool_use_id は後から書き足す", async () => {
    const s = await online();
    const content = filler(300);
    await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 100)] });
    const sub: Ses = { ...MAIN, agent_id: "a1b2c3d4e5f6a7b8c", parent_file_id: FILE(1) };
    const response = await s.post({ chunks: [sliceChunk(sub, FILE(9), content, 0, 100)] });
    expect(results(response.body)[0]).toEqual({ result: "stored", next_offset: 100 });
    expect(sessionRow(s.e, sub)).toMatchObject({ agent_id: "a1b2c3d4e5f6a7b8c", parent_file_id: FILE(1), role: "organizer", files: { [FILE(9)]: { next_offset: 100 } } });
    expect(sessionRow(s.e, sub)?.tool_use_id).toBeUndefined();
    expect(Object.keys(sessionRow(s.e, MAIN)?.files ?? {})).toEqual([FILE(1)]);
    expect(chunkRows(s.e, sub)).toHaveLength(1);
    await s.post({ chunks: [sliceChunk({ ...sub, tool_use_id: "toolu_01" }, FILE(9), content, 100, 200)] });
    expect(sessionRow(s.e, sub)?.tool_use_id).toBe("toolu_01");
  });

  it("状態 16 個とチャンク 16 個の要求で、状態がすべて書かれ、チャンクもすべて stored", async () => {
    const s = await online();
    const content = filler(100);
    const sessions = Array.from({ length: 16 }, (_, i): Ses => ({ container_id: "dev-0", session_id: `organizer-${i + 1}`, role: "organizer" }));
    const statuses = sessions.map((ses) => ({ container_id: ses.container_id, session_id: ses.session_id, status: { schema: 1, updated_at: "2026-12-11T03:04:00.000Z", model: { id: "claude-opus-5-5", display_name: "Opus" } }, read_at: "2026-12-11T03:04:00.000Z" }));
    const response = await s.post({ chunks: sessions.map((ses) => sliceChunk(ses, FILE(1), content, 0, 100)), statuses });
    expect(response.status).toBe(200);
    expect(results(response.body).every((r) => r["result"] === "stored")).toBe(true);
    expect(s.e.table.rows("local").filter((row) => String(row["sk"]).startsWith("STATUS#"))).toHaveLength(16);
  });
});

describe("messagesCreate（保存の量の上限）", () => {
  it("stored のチャンクの本文のバイト数だけが今日の箱に足される", async () => {
    const s = await online();
    const content = filler(3000);
    await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 1000), sliceChunk(DEV_A, FILE(2), content, 0, 2000)] });
    expect(mh.machineRowNow(s.e)?.["stored_bytes_by_day"]).toEqual({ "2026-12-11": 3000 });
  });

  it("上限に達したマシンのチャンクの要求は 429 storage_limit と Retry-After で、何も書かない。ハートビートは通る", async () => {
    const s = await online({ limits: { maxStoredBytes: 1000 } });
    const content = filler(3000);
    // 上限の手前なら、この要求で上限を超える分も受ける
    const first = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 0, 999)] });
    expect(results(first.body)[0]?.["result"]).toBe("stored");
    const second = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 999, 2999)] });
    expect(results(second.body)[0]?.["result"]).toBe("stored");
    const before = mh.machineRowNow(s.e);
    const limited = await s.post({ chunks: [sliceChunk(MAIN, FILE(1), content, 2999, 3000)] });
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ status: 429, reason: "storage_limit" });
    expect(limited.headers["retry-after"]).toBe(String(Math.ceil((Date.parse("2026-12-12T00:00:00.000Z") - mh.NOW) / 1000)));
    expect(mh.machineRowNow(s.e)?.["version"]).toBe(before?.["version"]);
    expect(chunkRows(s.e)).toHaveLength(2);
    expect(await s.heartbeat({})).toBe(200);
  });
});

describe("messagesCreate のログと操作の記録", () => {
  it("成功した受け取りは操作の記録に行を増やさず、ログに本文が無い", async () => {
    const lines: string[] = [];
    const s = await online();
    const handler = createMachineHandler({ ...s.e.deps, logFor: (context) => createLogger(context, (line) => lines.push(line)) }, createLocalMachineRoutes(s.e.localDeps), createApprovalMachineRoutes({ github: null }));
    const bodyText = "acme-body-marker-0123456789";
    const content = utf8(`{"type":"user","message":"${bodyText}"}\n`);
    const chunk = sliceChunk(MAIN, FILE(1), content, 0, content.length);
    const original = s.e.handler;
    const before = s.e.table.rows("audit").length;
    Object.assign(s.e, { handler });
    const response = await s.post({ chunks: [chunk] });
    Object.assign(s.e, { handler: original });
    expect(response.status).toBe(200);
    expect(s.e.table.rows("audit")).toHaveLength(before);
    const everything = lines.join("\n");
    expect(everything).not.toContain(bodyText);
    expect(everything).not.toContain(String(chunk["body"]));
    expect(lines.some((line) => line.includes("チャンクを受けた"))).toBe(true);
  });
});

// ---- 手元の入力（フロントからの、問いへの答え #400 と会話の文 #401） ----

const QUESTION = `${"0123456789abcdef".repeat(2)}-1767000000000`;

describe("手元の入力（local_inputs.*）", () => {
  const sessionItem = (over: Record<string, unknown> = {}) => ({ machine_id: MCH, container_id: "dev-0", session_id: "organizer-1", ...over });
  const call = async (e: Env, operation: string, item: Record<string, unknown>, principal: Principal = human(OWNER), deps: DispatchDeps = e.deps): Promise<Record<string, unknown>> => firstOf(await dispatch(callOf(operation, item, principal), deps));
  let keys = 0;
  const create = (e: Env, over: Record<string, unknown> = {}, principal?: Principal) =>
    call(e, "local_inputs.create", { ...sessionItem(), question_id: QUESTION, answers: ["はい"], idempotency_key: `0190a0b0-0000-7000-8000-${String((keys += 1)).padStart(12, "0")}`, ...over }, principal);
  const machineAt = (e: Env) => e.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` });
  const allowInput = (e: Env, input: boolean) => e.table.seed("local", { ...machineAt(e), dev_container_input: input } as never);
  const opened = (over: Partial<LocalSessionRow> = {}): Env => {
    const e = env();
    // 書く操作は、ログインと利用者を結ぶ行を確かめる。human() はどの人も同じログインの印を持つので、持ち主のものを置く
    e.table.seed("users", { pk: "COGNITO#acme-sub-1", sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: "acme-sub-1", user_id: OWNER, bound_auth_time: "2026-12-11T03:00:00.000Z" });
    allowInput(e, true);
    seedSession(e, { open_questions: [QUESTION], ...over });
    return e;
  };
  const created = async (e: Env): Promise<string> => ((await create(e)) as { item: { input_id: string } }).item.input_id;
  const inputRow = (e: Env, inputId: string) => e.table.row("local", { pk: `MACHINE#${MCH}`, sk: `INPUT#${inputId}` });
  const setState = (e: Env, inputId: string, state: string) => e.table.seed("local", { ...inputRow(e, inputId), state } as never);
  const inputRows = (e: Env) => e.table.rows("local").filter((row) => String(row["sk"]).startsWith("INPUT#"));

  it("持ち主が開いている問いに答えると、渡す前の入力ができて一覧に出る。操作の記録に答えの文が残らない", async () => {
    const e = opened();
    const inputId = await created(e);
    expect(await call(e, "local_inputs.list", sessionItem())).toEqual({
      ok: true,
      items: [{ input_id: inputId, question_id: QUESTION, answers: ["はい"], state: "pending", created_at: new Date(NOW).toISOString() }],
      next_cursor: null,
    });
    expect(JSON.stringify(e.table.rows("audit"))).toContain("local_inputs.create");
    expect(JSON.stringify(e.table.rows("audit"))).not.toContain("はい");
  });

  it("使った機能の名前は、操作の記録の 1 行だけに残し、入力の行と一覧には出さない（#2580）", async () => {
    const e = opened();
    const sent = (await create(e, { question_id: null, answers: ["色を薄くして"], feature: "element_pick" })) as { item: { input_id: string } };
    expect(e.table.rows("audit").flatMap((row) => row["feature"] ?? [])).toEqual(["element_pick"]);
    expect(inputRow(e, sent.item.input_id)).not.toHaveProperty("feature");
    expect(JSON.stringify(await call(e, "local_inputs.list", sessionItem()))).not.toContain("element_pick");
    // 受けなかった文は、使ったことにならない
    expect(await create(e, { answers: [], feature: "onboarding" })).toMatchObject({ ok: false });
    expect(e.table.rows("audit").filter((row) => row["feature"] !== undefined)).toHaveLength(1);
  });

  it("ほかの人には、答える・読む・取り下げるのどれも 404 で、行が増えない", async () => {
    const e = opened();
    const inputId = await created(e);
    e.table.seed("users", { pk: "COGNITO#acme-sub-2", sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: "acme-sub-2", user_id: OTHER, bound_auth_time: "2026-12-11T03:00:00.000Z" });
    const other: Principal = { ...human(OTHER), cognitoSub: "acme-sub-2" } as Principal;
    expect(await create(e, {}, other)).toMatchObject({ ok: false, status: 404, reason: "not_found" });
    expect(await call(e, "local_inputs.list", sessionItem(), other)).toMatchObject({ ok: false, status: 404 });
    expect(await call(e, "local_inputs.withdraw", { machine_id: MCH, input_id: inputId }, other)).toMatchObject({ ok: false, status: 404 });
    expect(inputRows(e)).toHaveLength(1);
  });

  it("本人の委任（AI）は、読めても、答える・取り下げるは 403 human_only", async () => {
    const e = opened();
    const inputId = await created(e);
    const agent = delegation(OWNER, { projectIds: [PRJ], localMachines: true });
    expect(await call(e, "local_inputs.list", sessionItem(), agent)).toMatchObject({ ok: true, items: [{ input_id: inputId }] });
    const items = { "local_inputs.create": { ...sessionItem(), question_id: QUESTION, answers: ["はい"], idempotency_key: "0190a0b0-0000-7000-8000-00000000ffff" }, "local_inputs.withdraw": { machine_id: MCH, input_id: inputId } };
    for (const [operation, item] of Object.entries(items)) {
      expect(await dispatch(callOf(operation, item, agent), e.deps)).toMatchObject({ kind: "problem", status: 403, reason: "human_only" });
    }
    expect(inputRows(e)).toHaveLength(1);
  });

  it("閉じた問い・役割が conductor の会話・無い会話・登録を解除したマシンには作れない", async () => {
    expect(await create(opened({ open_questions: [] }))).toMatchObject({ ok: false, status: 409, reason: "question_closed" });
    expect(await create(opened({ role: "conductor" }))).toMatchObject({ ok: false, status: 403, reason: "local_readonly" });
    expect(await create(opened(), { session_id: "missing-1" })).toMatchObject({ ok: false, status: 404 });
    expect(await create(opened({ expire_at: SEC(NOW) }))).toMatchObject({ ok: false, status: 404 });
    expect(await create(opened({ machine_id: DELETED_MCH }), { machine_id: DELETED_MCH })).toMatchObject({ ok: false, status: 404 });
  });

  it("会話の文は、問いが開いていなくても持ち主が送れる。ほかの人は 404、本人の委任は 403 human_only、役割が conductor の会話には 403 local_readonly", async () => {
    const e = opened({ open_questions: [] });
    const message = { question_id: null, answers: ["テストも足して"] };
    expect(await create(e, message)).toMatchObject({ ok: true });
    expect(await call(e, "local_inputs.list", sessionItem())).toMatchObject({ items: [{ ...message, state: "pending" }] });
    e.table.seed("users", { pk: "COGNITO#acme-sub-2", sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: "acme-sub-2", user_id: OTHER, bound_auth_time: "2026-12-11T03:00:00.000Z" });
    expect(await create(e, message, { ...human(OTHER), cognitoSub: "acme-sub-2" } as Principal)).toMatchObject({ ok: false, status: 404 });
    const item = { ...sessionItem(), ...message, idempotency_key: "0190a0b0-0000-7000-8000-00000000fffe" };
    expect(await dispatch(callOf("local_inputs.create", item, delegation(OWNER, { projectIds: [PRJ], localMachines: true })), e.deps)).toMatchObject({ kind: "problem", status: 403, reason: "human_only" });
    expect(inputRows(e)).toHaveLength(1);
    expect(await create(opened({ role: "conductor" }), message)).toMatchObject({ ok: false, status: 403, reason: "local_readonly" });
  });

  it("PC で許していないマシンの開発コンテナの会話へは、答えも文も 409 local_machine_read_only で断る。セッションのコンテナの会話と、読むことは断らない（#794）", async () => {
    const message = { question_id: null, answers: ["テストも足して"] };
    const refused = { ok: false, status: 409, reason: "local_machine_read_only" };
    for (const [machine, over] of [["許していない", { dev_container_input: false }], ["前の版のまま", { dev_container_input: undefined }]] as const) {
      const e = opened();
      const { dev_container_input: _removed, ...row } = { ...machineAt(e) };
      e.table.seed("local", { ...row, ...(over.dev_container_input === undefined ? {} : over) } as never);
      expect(await create(e), machine).toMatchObject(refused);
      expect(await create(e, message), machine).toMatchObject(refused);
      expect(inputRows(e)).toEqual([]);
      expect(await call(e, "local_inputs.list", sessionItem())).toMatchObject({ ok: true, items: [] });
    }
    const ses = opened({ container_id: id("ses", 1) });
    allowInput(ses, false);
    expect(await create(ses, { ...message, container_id: id("ses", 1) })).toMatchObject({ ok: true });
  });

  describe("応答の停止（#765）", () => {
    const SES = id("ses", 1);
    const item = { ...sessionItem({ container_id: SES }), idempotency_key: "0190a0b0-0000-7000-8000-00000000fffd" };
    const stoppable = (over: Partial<LocalSessionRow> = {}) => opened({ container_id: SES, open_questions: [], ...over });

    it("持ち主が作ると、渡す前の停止として一覧に出て、取り下げはできない", async () => {
      const e = stoppable();
      const { item: made } = (await call(e, "local_inputs.interrupt", item)) as { item: { input_id: string } };
      expect(await call(e, "local_inputs.list", sessionItem({ container_id: SES }))).toMatchObject({ items: [{ input_id: made.input_id, question_id: null, answers: [], interrupt: true, state: "pending" }] });
      expect(await call(e, "local_inputs.withdraw", { machine_id: MCH, input_id: made.input_id })).toMatchObject({ status: 409, reason: "input_closed" });
    });

    it("ほかの人は 404、本人の委任は 403 human_only、役割が conductor の会話は 403 local_readonly で断り、何も作らない", async () => {
      const e = stoppable();
      e.table.seed("users", { pk: "COGNITO#acme-sub-2", sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: "acme-sub-2", user_id: OTHER, bound_auth_time: "2026-12-11T03:00:00.000Z" });
      expect(await call(e, "local_inputs.interrupt", item, { ...human(OTHER), cognitoSub: "acme-sub-2" } as Principal)).toMatchObject({ ok: false, status: 404 });
      expect(await dispatch(callOf("local_inputs.interrupt", item, delegation(OWNER, { projectIds: [PRJ], localMachines: true })), e.deps)).toMatchObject({ kind: "problem", status: 403, reason: "human_only" });
      expect(inputRows(e)).toEqual([]);
      const run = stoppable({ role: "conductor" });
      expect(await call(run, "local_inputs.interrupt", item)).toMatchObject({ ok: false, status: 403, reason: "local_readonly" });
      expect(inputRows(run)).toEqual([]);
    });

    it("渡せないまま 90 秒を過ぎた停止は、止められなかったもの（withdrawn）として出す", async () => {
      const e = stoppable();
      const { item: made } = (await call(e, "local_inputs.interrupt", item)) as { item: { input_id: string } };
      e.table.seed("local", { ...inputRow(e, made.input_id), created_at: new Date(NOW - 90_001).toISOString() } as never);
      expect(await call(e, "local_inputs.list", sessionItem({ container_id: SES }))).toMatchObject({ items: [{ state: "withdrawn" }] });
    });
  });

  describe("渡し始めた後の文の取り消し（#2375）", () => {
    const SES = id("ses", 1);
    const item = { ...sessionItem({ container_id: SES }), idempotency_key: "0190a0b0-0000-7000-8000-00000000fffc" };
    /** 文を 1 つ送り、状態を移した会話 */
    const sentIn = async (state: string, features: string[] = ["message_cancel"]) => {
      const e = opened({ container_id: SES });
      e.table.seed("local", { ...machineAt(e), dev_container_input: true, runtime_version: "2026.1225.1", runtime_features: features } as never);
      const { item: made } = (await create(e, { ...sessionItem({ container_id: SES }), question_id: null, answers: ["間違えた文"] })) as { item: { input_id: string } };
      setState(e, made.input_id, state);
      return { e, inputId: made.input_id, cancel: () => call(e, "local_inputs.interrupt", { ...item, message_id: made.input_id }) };
    };

    it.each(["claimed", "delivered"])("%s の文には、その文を指す応答の停止を作り、一覧に出す", async (state) => {
      const { e, inputId, cancel } = await sentIn(state);
      const { item: stop } = (await cancel()) as { item: { input_id: string } };
      expect(stop.input_id).not.toBe(inputId);
      expect(await call(e, "local_inputs.list", sessionItem({ container_id: SES }))).toMatchObject({ items: [{ input_id: inputId, state }, { input_id: stop.input_id, interrupt: true, message_id: inputId, state: "pending" }] });
    });

    it("渡す前の文は、その場で取り下げる", async () => {
      const { e, inputId, cancel } = await sentIn("pending");
      expect(await cancel()).toEqual({ ok: true, item: { input_id: inputId } });
      expect(inputRows(e)).toMatchObject([{ state: "withdrawn" }]);
    });

    it("終わった文は 409、無い文は 404、受け取れない版の nd ランタイムのマシンは 409 already_delivered で断り、何も作らない", async () => {
      for (const state of ["failed", "withdrawn"]) expect(await (await sentIn(state)).cancel()).toMatchObject({ status: 409, reason: "input_closed" });
      const old = await sentIn("claimed", []);
      expect(await old.cancel()).toMatchObject({ status: 409, reason: "already_delivered" });
      expect(await call(old.e, "local_inputs.interrupt", { ...item, idempotency_key: "0190a0b0-0000-7000-8000-00000000fffb", message_id: "inp_0190a0b0-0000-7000-8000-00000000fff0" })).toMatchObject({ status: 404 });
      expect(inputRows(old.e)).toHaveLength(1);
    });

    it("停止は読める版の nd ランタイムにだけ渡し、外したと返された文は取り消したものになる。問いへの答えと停止は、外したことにできない", async () => {
      const { e, inputId, cancel } = await sentIn("claimed");
      const { item: stop } = (await cancel()) as { item: { input_id: string } };
      const given = async (cancels: boolean) => (await inputsList(e.table.db, MCH, { messages: true, interrupts: true }, NOW, null, cancels))!.inputs.map((i) => [i.input_id, i.message_id]);
      expect(await given(false)).toEqual([[inputId, undefined]]);
      expect(await given(true)).toEqual([[inputId, undefined], [stop.input_id, inputId]]);
      const { item: { input_id: answer } } = (await create(e, { ...sessionItem({ container_id: SES }) })) as { item: { input_id: string } };
      setState(e, answer, "claimed");
      const recorded = await inputResultsCreate(e.table.db, MCH, { results: [{ input_id: inputId, state: "withdrawn" }, { input_id: answer, state: "withdrawn" }, { input_id: stop.input_id, state: "withdrawn" }] }, NOW);
      expect(recorded!.results).toEqual(["recorded", "closed", "closed"]);
      expect(recorded!.ended.map((row) => row.input_id)).toEqual([inputId]);
      expect(await writeAtomically(e.table.db, recorded!.writes)).toMatchObject({ ok: true });
      expect(inputRow(e, inputId)).toMatchObject({ state: "withdrawn" });
    });
  });

  describe("許す命令の印（#1492）", () => {
    const SES = id("ses", 1);
    const commands = { skills: [{ name: "ndf:release", description: "Release." }], builtins: ["compact", "clear"] as ("compact" | "clear")[] };
    const sent = async (e: Env, text: string, over: Record<string, unknown> = {}) => {
      const out = (await create(e, { ...sessionItem({ container_id: SES }), question_id: null, answers: [text], ...over })) as { item: { input_id: string } };
      return inputRow(e, out.item.input_id);
    };

    it("会話が打てると知らせた許す命令の形の文だけに、命令の印を付ける", async () => {
      const e = opened({ container_id: SES, commands });
      expect(await sent(e, "/compact")).toMatchObject({ answers: ["/compact"], command: true });
      expect(await sent(e, " /compact 決めたことを残す ")).toMatchObject({ command: true });
      expect(await sent(e, "/clear")).toMatchObject({ command: true });
    });

    it.each([
      ["許していない命令", "/permissions"],
      ["Skill の文", "/ndf:release 1.2.3"],
      ["! の文", "! touch /tmp/x"],
      ["引数を取らない命令に引数を付けた文", "/clear すべて"],
      ["引数に改行のある文", "/compact 1 行目\n/permissions"],
      ["文の途中の /", "src/compact を見て"],
    ])("%s には付けず、ふつうの文として残す", async (_name, text) => {
      const e = opened({ container_id: SES, commands });
      expect(await sent(e, text)).not.toHaveProperty("command");
    });

    it("一覧を送らない版の会話・builtins に無い命令・開発コンテナの会話・出所の付いた文には付けない", async () => {
      expect(await sent(opened({ container_id: SES }), "/compact")).not.toHaveProperty("command");
      expect(await sent(opened({ container_id: SES, commands: { skills: [], builtins: ["clear"] } }), "/compact")).not.toHaveProperty("command");
      const dev = opened({ commands });
      const out = (await create(dev, { question_id: null, answers: ["/compact"] })) as { item: { input_id: string } };
      expect(inputRow(dev, out.item.input_id)).not.toHaveProperty("command");
      expect(await sent(opened({ container_id: SES, commands }), "/compact", { origin: "ask_conversation" })).not.toHaveProperty("command");
    });

    // NOTE: 現状固定（#1728 のリファクタリングの前に、問いへの答えに出所と命令の印を付けないことを今の出力で固定する）。根拠は仕様でなく今の出力
    it("問いへの答えには、出所も命令の印も付けない（現状固定）", async () => {
      const e = opened({ container_id: SES, commands });
      const out = (await create(e, { ...sessionItem({ container_id: SES }), answers: ["/compact"], origin: "ask_conversation" })) as { item: { input_id: string } };
      const row = inputRow(e, out.item.input_id);
      expect(row).toMatchObject({ question_id: QUESTION, answers: ["/compact"] });
      expect(row).not.toHaveProperty("origin");
      expect(row).not.toHaveProperty("command");
    });
  });

  it("渡す前なら取り下げられ、渡し始めた後は 409 already_delivered、終わった後は 409 input_closed", async () => {
    const e = opened();
    const inputId = await created(e);
    const withdraw = () => call(e, "local_inputs.withdraw", { machine_id: MCH, input_id: inputId });
    for (const state of ["claimed", "delivered"]) {
      setState(e, inputId, state);
      expect(await withdraw()).toMatchObject({ ok: false, status: 409, reason: "already_delivered" });
    }
    setState(e, inputId, "pending");
    expect(await withdraw()).toEqual({ ok: true, item: { input_id: inputId } });
    expect(inputRow(e, inputId)).toMatchObject({ state: "withdrawn" });
    expect(await withdraw()).toMatchObject({ ok: false, status: 409, reason: "input_closed" });
  });

  it("渡せなかった文は、届いていないと確かかを一覧に返し、持ち主が消せる。渡せなかった答えは消せない（#849）", async () => {
    const e = opened();
    for (const [over, removed] of [[{ question_id: null, answers: ["続けて"] }, { ok: true }], [{}, { status: 409, reason: "input_closed" }]] as const) {
      const { item } = (await create(e, over)) as { item: { input_id: string } };
      const failed = { input_id: item.input_id, state: "failed" as const, ...("question_id" in over ? { failure: "not_delivered" as const } : {}) };
      const recorded = await inputResultsCreate(e.table.db, MCH, { results: [failed] }, NOW);
      expect(await writeAtomically(e.table.db, recorded!.writes)).toMatchObject({ ok: true });
      expect(((await call(e, "local_inputs.list", sessionItem())) as { items: unknown[] }).items).toContainEqual(expect.objectContaining(failed));
      expect(await call(e, "local_inputs.withdraw", { machine_id: MCH, input_id: item.input_id })).toMatchObject(removed);
      if ("question_id" in over) expect(inputRow(e, item.input_id)).toMatchObject({ state: "withdrawn" });
    }
  });

  it("24 時間を過ぎた入力は一覧に出ず、取り下げも 404", async () => {
    const e = opened();
    const inputId = await created(e);
    e.table.seed("local", { ...inputRow(e, inputId), expire_at: SEC(NOW) } as never);
    expect(await call(e, "local_inputs.list", sessionItem())).toMatchObject({ items: [] });
    expect(await call(e, "local_inputs.withdraw", { machine_id: MCH, input_id: inputId })).toMatchObject({ status: 404 });
  });

  it("本人が一覧を読むと、渡す前の入力のあるマシンの接続だけへ input の通知が届く。無ければ届かない", async () => {
    const e = opened();
    const connections = fakeConnections();
    const deps: DispatchDeps = { ...e.deps, handlers: createLocalHandlers({ connections }) };
    for (const [machineId, connectionId] of [[MCH, "conn-a"], [id("mch", 4), "conn-b"]] as const) {
      e.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, machine_id: machineId, connection_id: connectionId, connected_at: new Date(NOW).toISOString(), expire_at: SEC(NOW) + 3600 }));
    }
    await call(e, "local_inputs.list", sessionItem(), human(OWNER), deps);
    expect(connections.posted).toEqual([]);
    const inputId = await created(e);
    await call(e, "local_inputs.list", sessionItem(), human(OWNER), deps);
    expect(connections.posted).toEqual([{ connectionId: "conn-a", data: '{"type":"input"}' }]);
    // 作業の終わりを待つ古い文では、起こし続けない
    e.table.seed("local", { ...inputRow(e, inputId), created_at: new Date(NOW - 10_000).toISOString() } as never);
    await call(e, "local_inputs.list", sessionItem(), human(OWNER), deps);
    setState(e, inputId, "claimed");
    await call(e, "local_inputs.list", sessionItem(), human(OWNER), deps);
    expect(connections.posted).toHaveLength(1);
  });

  it("PC の会話へは、答えも文も作れない（#744）", async () => {
    const e = opened({ container_id: "host" });
    expect(await create(e, { container_id: "host" })).toMatchObject({ ok: false, status: 400 });
    expect(inputRows(e)).toEqual([]);
  });

  it("会話の一覧は、開いている問いの ID を載せる（前の形の行では空）", async () => {
    const e = opened();
    seedSession(e, { session_id: "organizer-2" });
    const { items } = (await call(e, "local_sessions.list", {})) as { items: { session_id: string; open_questions: string[] }[] };
    expect(Object.fromEntries(items.map((s) => [s.session_id, s.open_questions]))).toEqual({ "organizer-1": [QUESTION], "organizer-2": [] });
  });
});

describe("同じ持ち主の 2 台のマシン（#403）", () => {
  const SECOND = id("mch", 4);
  let keys = 0;

  // 2 台に、同じ置き場と ID の会話を置く。チャンクの本文だけが違う
  function twoMachines() {
    const e = env();
    e.table.seed("users", { pk: "COGNITO#acme-sub-1", sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: "acme-sub-1", user_id: OWNER, bound_auth_time: "2026-12-11T03:00:00.000Z" });
    e.table.seed("local", writeRow(machineCodec, machineOf(OWNER, SECOND, { name: "acme-laptop", dev_container_input: true })));
    e.table.seed("local", writeRow(machineCodec, machineOf(OWNER, MCH, { dev_container_input: true })));
    e.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, active: 2 }));
    for (const [machineId, byte] of [[MCH, 1], [SECOND, 2]] as const) {
      seedSession(e, { machine_id: machineId, open_questions: machineId === MCH ? [QUESTION] : [] });
      seedChunks(e, [base], { machine_id: machineId, length: 1, body: new Uint8Array([byte]) });
    }
    const handlers = { ...createLocalHandlers({}), "machines.delete": machinesDeleteHandler() };
    const deps: DispatchDeps = { ...e.deps, handlers, scope: { ...e.deps.scope, projectOfTarget: async (op) => localTargetOf(op) ?? machineTargetOf(op) } };
    const call = async (operation: string, machineId: string, over: Record<string, unknown> = {}) =>
      firstOf(await dispatch(callOf(operation, { machine_id: machineId, ...over }, human(OWNER)), deps)) as { ok: boolean; status?: number; items?: Record<string, unknown>[]; item?: Record<string, unknown> };
    const session = { container_id: "dev-0", session_id: "organizer-1" };
    const write = (operation: string, machineId: string, over: Record<string, unknown>) => call(operation, machineId, { ...over, idempotency_key: `0190a0b0-0000-7000-8000-${String((keys += 1)).padStart(12, "0")}` });
    return { call, session, write };
  }

  it("会話・問い・送る文が、同じ置き場と ID の別のマシンの会話に混ざらない", async () => {
    const { call, session, write } = twoMachines();
    for (const [machineId, byte, questions] of [[MCH, 1, [QUESTION]], [SECOND, 2, []]] as const) {
      expect((await call("local_messages.list", machineId, session)).items).toMatchObject([{ body: Buffer.from([byte]).toString("base64") }]);
      expect((await call("local_sessions.list", machineId, session)).items).toMatchObject([{ machine_id: machineId, open_questions: questions }]);
    }
    const answer = { ...session, question_id: QUESTION, answers: ["はい"] };
    expect(await write("local_inputs.create", SECOND, answer)).toMatchObject({ ok: false, status: 409, reason: "question_closed" });
    const answered = await write("local_inputs.create", MCH, answer);
    const sent = await write("local_inputs.create", SECOND, { ...session, question_id: null, answers: ["2 台目へ"] });
    expect((await call("local_inputs.list", MCH, session)).items).toMatchObject([{ input_id: answered.item?.["input_id"], answers: ["はい"] }]);
    expect((await call("local_inputs.list", SECOND, session)).items).toMatchObject([{ input_id: sent.item?.["input_id"], answers: ["2 台目へ"] }]);
    // 別のマシンの入力は取り下げられない
    expect(await call("local_inputs.withdraw", MCH, { input_id: sent.item?.["input_id"] })).toMatchObject({ ok: false, status: 404 });
  });

  it("マシンを外すと、そのマシンの会話は読めず送れなくなり、もう 1 台の会話は読める", async () => {
    const { call, session, write } = twoMachines();
    expect(await write("machines.delete", SECOND, { removal_kind: "no_longer_used" })).toMatchObject({ ok: true });
    expect((await call("local_sessions.list", SECOND)).items).toEqual([]);
    expect(await call("local_messages.list", SECOND, session)).toMatchObject({ ok: false, status: 404 });
    expect(await call("local_inputs.list", SECOND, session)).toMatchObject({ ok: false, status: 404 });
    expect(await write("local_inputs.create", SECOND, { ...session, question_id: null, answers: ["届かない"] })).toMatchObject({ ok: false, status: 404 });
    expect((await call("local_sessions.list", MCH)).items).toHaveLength(1);
    expect((await call("local_messages.list", MCH, session)).items).toHaveLength(1);
  });
});

describe("手元の入力の受け渡し（エンドポイント machine）", () => {
  const INPUTS_PATH = "/v1/machine/local_inputs/list";
  const RESULTS_PATH = "/v1/machine/local_input_results/create";
  const inputId = (n: number) => id("inp", n);
  const seedInput = (e: mh.Env, n: number, over: Partial<LocalInputRow> = {}) =>
    e.table.seed(
      "local",
      writeRow(localInputCodec, {
        schema_version: 1,
        version: 1,
        incarnation: mh.INCARNATION,
        machine_id: mh.MCH,
        input_id: inputId(n),
        container_id: "dev-0",
        session_id: "organizer-1",
        question_id: QUESTION,
        answers: [`答え ${n}`],
        state: "pending",
        created_at: new Date(mh.NOW).toISOString(),
        expire_at: Math.floor(mh.NOW / 1000) + 86_400,
        ...over,
      }),
    );
  const stateOf = (e: mh.Env, n: number) => e.table.row("local", { pk: `MACHINE#${mh.MCH}`, sk: `INPUT#${inputId(n)}` })?.["state"];
  const heartbeat = async (s: Session, sessions: Record<string, unknown>[] = []) => (await s.step(mh.HEARTBEAT_PATH, mh.heartbeatBody({ sessions }))).body;

  it("自分のマシンの、終わっていない入力だけを古い順に 16 まで返す。ほかのマシンの入力は返さない", async () => {
    const s = await online();
    expect((await s.step(INPUTS_PATH, {})).body).toEqual({ inputs: [], request_interval_seconds: 60 });
    expect((await heartbeat(s))["has_inputs"]).toBeUndefined();
    for (let n = 20; n >= 1; n -= 1) seedInput(s.e, n, n === 1 ? { state: "claimed" } : n === 2 ? { state: "delivered" } : n === 3 ? { state: "withdrawn" } : n === 4 ? { expire_at: Math.floor(mh.NOW / 1000) } : {});
    seedInput(s.e, 30, { machine_id: id("mch", 9) });
    // 表へ直に置いたので、入力を書く操作が進める PC の印の番号も進める
    const mark = s.e.table.row("local", { pk: `MACHINE#${mh.MCH}`, sk: "MARK" })!;
    s.e.table.seed("local", { ...mark, asks: Number(mark["asks"] ?? 0) + 1 } as never);
    const { body, status } = await s.step(INPUTS_PATH, {});
    expect(status).toBe(200);
    const inputs = body["inputs"] as { input_id: string; state: string }[];
    expect(inputs.map((i) => i.input_id)).toEqual([1, ...Array.from({ length: 15 }, (_, i) => i + 5)].map(inputId));
    expect(inputs[0]).toEqual({ input_id: inputId(1), container_id: "dev-0", session_id: "organizer-1", question_id: QUESTION, answers: ["答え 1"], state: "claimed" });
    expect((await heartbeat(s))["has_inputs"]).toBe(true);
  });

  it("結果は pending → claimed → delivered の順にだけ進み、送り直しは recorded、取り下げた・終わった・無い入力は closed", async () => {
    const s = await online();
    for (const n of [1, 2]) seedInput(s.e, n);
    seedInput(s.e, 3, { state: "withdrawn" });
    const report = async (results: readonly (readonly [number, string])[]) => {
      const response = await s.step(RESULTS_PATH, { results: results.map(([n, state]) => ({ input_id: inputId(n), state })) });
      expect(response.status).toBe(200);
      return response.body["results"];
    };
    expect(await report([[1, "delivered"], [2, "failed"], [3, "claimed"], [4, "claimed"]])).toEqual(["closed", "recorded", "closed", "closed"]);
    expect(await report([[1, "claimed"], [2, "claimed"]])).toEqual(["recorded", "closed"]);
    expect(await report([[1, "claimed"]])).toEqual(["recorded"]);
    expect(await report([[1, "delivered"]])).toEqual(["recorded"]);
    expect(await report([[1, "failed"]])).toEqual(["closed"]);
    expect([1, 2, 3].map((n) => stateOf(s.e, n))).toEqual(["delivered", "failed", "withdrawn"]);
  });

  it("会話の文は、受け取れる版の nd ランタイムにだけ、会話ごとに最も古い 1 つを、最も新しい文の持ち主の呼び名と返す。渡らなかった文は渡す前に戻せる", async () => {
    const s = await online();
    seedInput(s.e, 1);
    for (const n of [2, 3]) seedInput(s.e, n, { question_id: null, owner_name: "acme-before" });
    seedInput(s.e, 4, { question_id: null, session_id: "organizer-2", owner_name: "acme-owner" });
    const list = async (body: Record<string, unknown>) => (await s.step(INPUTS_PATH, body)).body as { inputs: { input_id: string }[]; owner_name?: string };
    const ids = (body: { inputs: { input_id: string }[] }) => body.inputs.map((i) => i.input_id);
    const old = await list({});
    expect([ids(old), old.owner_name]).toEqual([[inputId(1)], undefined]);
    const body = await list({ messages: true });
    expect([ids(body), body.owner_name]).toEqual([[1, 2, 4].map(inputId), "acme-owner"]);
    const report = async (state: string) => (await s.step(RESULTS_PATH, { results: [{ input_id: inputId(2), state }] })).body["results"];
    expect(await report("claimed")).toEqual(["recorded"]);
    expect(await report("pending")).toEqual(["recorded"]);
    expect(stateOf(s.e, 2)).toBe("pending");
    await report("claimed");
    expect(await report("delivered")).toEqual(["recorded"]);
    expect(await report("pending")).toEqual(["closed"]);
    expect(ids(await list({ messages: true }))).toEqual([1, 3, 4].map(inputId));
  });

  it("待っている返事の要らない知らせは、同じ会話の後の文の後に返す。渡し始めた知らせは追い越さない（#3601）", async () => {
    const s = await online();
    const notice = triageReportText([{ outcome: "answered", title: "見本", repository: "acme/web", issue: null, reason: null }])!;
    seedInput(s.e, 1, { question_id: null, origin: "ask_conversation", answers: [notice] });
    seedInput(s.e, 2, { question_id: null });
    const ids = async () => ((await s.step(INPUTS_PATH, { messages: true, origins: true })).body["inputs"] as { input_id: string }[]).map((i) => i.input_id);
    const report = async (n: number, state: string) => expect((await s.step(RESULTS_PATH, { results: [{ input_id: inputId(n), state }] })).body["results"]).toEqual(["recorded"]);
    expect(await ids()).toEqual([inputId(2)]);
    await report(2, "claimed");
    await report(2, "delivered");
    expect(await ids()).toEqual([inputId(1)]);
    await report(1, "claimed");
    seedInput(s.e, 3, { question_id: null });
    expect(await ids()).toEqual([inputId(1)]);
  });

  it("命令の印の付いた入力は、印を読める版にだけ印ごと渡し、前の版には渡さない。同じ会話の次の文は命令が終わるまで待つ（#1492）", async () => {
    const s = await online();
    seedInput(s.e, 1, { question_id: null, answers: ["/compact"], command: true });
    seedInput(s.e, 2, { question_id: null, answers: ["続けて"] });
    const machine = async (body: Record<string, unknown>) => ((await s.step(INPUTS_PATH, body)).body["inputs"] as Record<string, unknown>[]).map((i) => [i["input_id"], i["command"]]);
    expect(await machine({ messages: true, interrupts: true, origins: true })).toEqual([]);
    expect(await machine({ messages: true, interrupts: true, origins: true, commands: true })).toEqual([[inputId(1), true]]);
  });

  it("フロントの操作で送った会話の文は、持ち主の呼び名と一緒に渡る。応答の停止だけなら呼び名を付けない（#944）", async () => {
    const s = await online();
    expect(await s.heartbeat({ sessions: [{ ...MAIN, name: "acme-organizer", started_at: "2026-12-11T03:00:00.000Z", ndf_version: "11.4.7" }], dev_container_input: true })).toBe(200);
    const ctx = { principal: human(OWNER), db: s.e.userDb, clock: s.e.deps.clock } as unknown as HandlerContext;
    const create = async (operation: "local_inputs.create" | "local_inputs.interrupt", over: Record<string, unknown>) => {
      const out = await createLocalHandlers({})[operation]!({ machine_id: mh.MCH, container_id: MAIN.container_id, session_id: MAIN.session_id, ...over }, ctx);
      expect(out.result).toMatchObject({ ok: true });
      expect((await writeAtomically(s.e.userDb, out.writes)).ok).toBe(true);
    };
    const list = async () => (await s.step(INPUTS_PATH, { messages: true, interrupts: true })).body;
    await create("local_inputs.interrupt", {});
    const interrupt = await list();
    expect(interrupt["inputs"]).toHaveLength(1);
    expect(interrupt).not.toHaveProperty("owner_name");
    await create("local_inputs.create", { question_id: null, answers: ["続けて"] });
    expect(await list()).toMatchObject({ owner_name: "acme-owner", inputs: [{ interrupt: true }, { answers: ["続けて"] }] });
  });

  it("「会話に対処を頼む」の文は出所を持ち、フロントの一覧とマシンへ出所ごと渡る。出所を読めない前の版には渡さず、人の文は出所無しのまま（#1085）", async () => {
    const s = await online();
    expect(await s.heartbeat({ sessions: [{ ...MAIN, name: "acme-organizer", started_at: "2026-12-11T03:00:00.000Z", ndf_version: "11.4.7" }], dev_container_input: true })).toBe(200);
    const ctx = { principal: human(OWNER), db: s.e.userDb, clock: s.e.deps.clock } as unknown as HandlerContext;
    const handlers = createLocalHandlers({});
    const ids = { machine_id: mh.MCH, container_id: MAIN.container_id, session_id: MAIN.session_id };
    const create = async (over: Record<string, unknown>) => {
      const out = await handlers["local_inputs.create"]!({ ...ids, ...over }, ctx);
      expect((await writeAtomically(s.e.userDb, out.writes)).ok).toBe(true);
    };
    await create({ question_id: null, answers: ["見本: 止まっています"], origin: "ask_conversation" });
    await create({ question_id: null, answers: ["見本: 打った文"] });
    const screen = (await handlers["local_inputs.list"]!(ids, ctx)).result as unknown as { items: Record<string, unknown>[] };
    expect(screen.items.map((item) => [item["answers"], item["origin"]])).toEqual([[["見本: 止まっています"], "ask_conversation"], [["見本: 打った文"], undefined]]);
    const machine = async (body: Record<string, unknown>) => ((await s.step(INPUTS_PATH, body)).body["inputs"] as Record<string, unknown>[]).map((i) => [i["answers"], i["origin"]]);
    expect(await machine({ messages: true })).toEqual([[["見本: 打った文"], undefined]]);
    expect(await machine({ messages: true, origins: true })).toEqual([[["見本: 止まっています"], "ask_conversation"]]);
  });

  it("レフェリーが直せなかった止まりを載せたハートビートを受けると、そのセッションの会話へ対処の依頼を 1 回だけ作り、同じ応答で入力があると知らせる。操作の記録に 1 行残す（#1084・#1330）", async () => {
    const s = await online();
    const GAVE_UP = "止まりが直らない（build: 検査が落ちた）: レフェリーが 2 回捌いても同じ止まりが直らなかった";
    const container = `ses_01890a5d-ac96-774b-bcce-0000000000a1`;
    const team = `team_01890a5d-ac96-774b-bcce-000000000001`;
    // 席の無いチームのセッションは止める指示になるので、持ち主の席を置く
    s.e.table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: mh.INCARNATION, team_id: team, user_id: mh.OWNER, role: "owner", added_at: "2026-12-01T00:00:00.000Z" } as never));
    s.e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: mh.INCARNATION, machine_id: mh.MCH, session_id: container, project_id: `prj_01890a5d-ac96-774b-bcce-000000000001`, team_id: team, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: "2026-12-11T03:00:00.000Z", updated_at: "2026-12-11T03:00:00.000Z" } as never));
    const queue = { status_version: "1", state: "running", concurrency: null, running: null, items: [{ kind: "issue", repo: "web", name: "#7", result: "escalated", reason: GAVE_UP, title: null, position: null, waits: null }], runs: [{ repo: "web", issue: 7, result: "stopped", step: "build", reason: "検査が落ちた", pr: null, usd: 0, started_at: null, updated_at: "2026-12-11T03:00:00.000Z", steps: null, settled: false }] };
    const beat = async () => s.step(mh.HEARTBEAT_PATH, mh.heartbeatBody({ sessions: [{ container_id: container, session_id: "organizer-1", role: "organizer", name: "acme-organizer", started_at: "2026-12-11T03:00:00.000Z", ndf_version: "11.4.7" }], queues: [{ session_id: container, queue }] }));
    const first = await beat();
    expect([first.status, first.body["has_inputs"]]).toEqual([200, true]);
    await beat();
    // 人へ回すコマンドに添える失敗の要約値。リポジトリ・名前・理由の組から作る
    const digest = createHash("sha256").update(JSON.stringify(["web", "#7", GAVE_UP])).digest("hex");
    const inputs = (await s.step(INPUTS_PATH, { messages: true, origins: true })).body["inputs"] as Record<string, unknown>[];
    expect(inputs.map(({ container_id, session_id, answers, origin }) => ({ container_id, session_id, answers, origin }))).toEqual([
      { container_id: container, session_id: "organizer-1", answers: [`「web#7」が止まっています。\n理由: ${GAVE_UP}\n記録: web の ndf run --status\n原因を調べて、人に問わずにオーガナイザーの権限で解決してください。取り返しのつかない操作（本番の資源の削除・本番へのマージなど）だけは、先に確認してください。\nフロントにはまだ出していません。人の判断か作業が必要なときだけ、次のコマンドで人へ回してください。20 分のうちに直らなければ、そのまま人へ出ます。\n- nd-approvals escalate-failure ${digest} --reason <人へ回す理由> --todo <人がすること>`], origin: "ask_conversation" },
    ]);
    expect(s.e.table.rows("audit").filter((row) => row["operation"] === "local_inputs.create")).toMatchObject([{ channel: "machine" }]);
  });

  it("応答の停止は、受け取れる版の nd ランタイムにだけ、待っている文があっても返す。90 秒を過ぎたものは返さない。結果は渡す前から直に移る（#765）", async () => {
    const s = await online();
    const stop: Partial<LocalInputRow> = { question_id: null, answers: [], interrupt: true };
    seedInput(s.e, 1, { question_id: null });
    seedInput(s.e, 2, stop);
    seedInput(s.e, 3, stop);
    seedInput(s.e, 4, { ...stop, created_at: new Date(mh.NOW - 90_001).toISOString() });
    const ids = async (body: Record<string, unknown>) => ((await s.step(INPUTS_PATH, body)).body["inputs"] as { input_id: string }[]).map((i) => i.input_id);
    expect(await ids({ messages: true })).toEqual([inputId(1)]);
    expect(await ids({ messages: true, interrupts: true })).toEqual([1, 2, 3].map(inputId));
    const { body } = await s.step(RESULTS_PATH, { results: [{ input_id: inputId(2), state: "delivered" }, { input_id: inputId(3), state: "failed" }, { input_id: inputId(1), state: "delivered" }] });
    expect(body["results"]).toEqual(["recorded", "recorded", "closed"]);
    expect([2, 3].map((n) => stateOf(s.e, n))).toEqual(["delivered", "failed"]);
  });

  it("形の違う本文は 400 で、何も変えない", async () => {
    const s = await online();
    seedInput(s.e, 1);
    expect((await s.step(INPUTS_PATH, { machine_id: mh.MCH })).status).toBe(400);
    const twice = { input_id: inputId(1), state: "claimed" };
    for (const body of [{ results: [] }, { results: [{ ...twice, state: "unknown" }] }, { results: [twice, twice] }]) expect((await s.step(RESULTS_PATH, body)).status).toBe(400);
    expect(stateOf(s.e, 1)).toBe("pending");
  });

  it("ハートビートの会話の状態を行に書き、一覧が返す。つながらなくなっても最後の状態のまま変えず、状態を送らない版の会話は null にする", async () => {
    const s = await online();
    const session = { container_id: "dev-0", session_id: "organizer-1", name: "acme", role: "organizer", started_at: "2026-12-11T03:00:00.000Z" };
    const listed = async (nowMs: number) => {
      const ctx = { db: s.e.table.db, principal: human(mh.OWNER), clock: { epochMs: () => nowMs }, requestScope: new Map() } as never;
      const { result } = await createLocalHandlers({})["local_sessions.list"]!({}, ctx);
      return (result as unknown as { items: { state: unknown; place_state: string }[] }).items.map((item) => [item.state, item.place_state]);
    };
    for (const kind of ["asking", "working", "waiting", "ended"]) {
      const state = { kind, at: "2026-12-11T03:30:00.000Z" };
      await heartbeat(s, [{ ...session, state }]);
      expect(await listed(mh.NOW)).toEqual([[state, "unknown"]]);
    }
    const last = { kind: "working", at: "2026-12-11T03:40:00.000Z" };
    await heartbeat(s, [{ ...session, state: last }]);
    expect(await listed(mh.NOW + 86_400_000)).toEqual([[last, "unknown"]]);
    // 一覧から外れただけ（一時停止・読めない回）では変えない
    await heartbeat(s);
    expect(sessionRow(s.e, MAIN)?.state).toEqual(last);
    await heartbeat(s, [session]);
    expect(await listed(mh.NOW)).toEqual([[null, "unknown"]]);
  });

  it("前の版の nd ランタイムが送る会話のタイトルは受けて捨て、行に書かず一覧にも返さない（#1328）", async () => {
    const s = await online();
    const session = { container_id: "dev-0", session_id: "organizer-1", name: "acme", role: "organizer", started_at: "2026-12-11T03:00:00.000Z" };
    const listed = async () => {
      const ctx = { db: s.e.table.db, principal: human(mh.OWNER), clock: { epochMs: () => mh.NOW }, requestScope: new Map() } as never;
      const { result } = await createLocalHandlers({})["local_sessions.list"]!({}, ctx);
      return (result as unknown as { items: Record<string, unknown>[] }).items;
    };
    await heartbeat(s, [{ ...session, title: "ログイン画面の改善" }]);
    expect((await listed()).map((item) => [item["name"], "title" in item])).toEqual([["acme", false]]);
    expect(sessionRow(s.e, MAIN)).not.toHaveProperty("title");
  });

  it("ハートビートの会話の開いている問いを行に書き、載らなければ空に戻す", async () => {
    const s = await online();
    const session = { container_id: "dev-0", session_id: "organizer-1", name: "acme", role: "organizer", started_at: "2026-12-11T03:00:00.000Z" };
    await heartbeat(s, [{ ...session, open_questions: [QUESTION] }]);
    expect(sessionRow(s.e, MAIN)?.open_questions).toEqual([QUESTION]);
    await heartbeat(s, [session]);
    expect(sessionRow(s.e, MAIN)?.open_questions).toEqual([]);
  });
});
