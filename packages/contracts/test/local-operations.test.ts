import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { itemReasonsOf, type OperationDef } from "../src/operation.ts";
import { operationByName, operationByRoute, OPERATIONS } from "../src/operations/index.ts";
import { LOCAL_MESSAGES_PAGE_MAX, LOCAL_READ_OPERATIONS } from "../src/operations/local.ts";
import {
  base64DecodedLength,
  CHUNK_LIMIT,
  chunkEnvelope,
  chunkItem,
  type ChunkItem,
  chunkRequest,
  type ChunkRequest,
  chunkResponse,
  type ChunkResponse,
  chunkResult,
  collectRequest,
  type CollectRequest,
  collectResponse,
  type CollectResponse,
  heartbeatPlace,
  heartbeatRequest,
  type HeartbeatRequest,
  heartbeatResponse,
  type HeartbeatResponse,
  heartbeatSession,
  machineProblem,
  type MachineProblem,
  ND_RUNTIME_MIN_VERSION,
  requestIntervalSeconds,
  RUNTIME_MIN_VERSION_HEADER,
  RUNTIME_VERSION_HEADER,
  socketMessage,
  type SocketMessage,
  STATUS_BATCH_MAX,
  statusItem,
  type StatusItem,
  TAIL_BYTES,
} from "../src/operations/machine-endpoint.ts";
import {
  agentId,
  BATCH_BODY_LIMIT,
  BATCH_MAX_CHUNKS,
  chunkKey,
  chunkRow,
  chunkSeqKey,
  connectionKey,
  connectionRow,
  localSessionKey,
  localSessionRow,
  machineCountKey,
  machineCountRow,
  machineKey,
  machineRow,
  purgeMarkKey,
  purgeMarkRow,
  readMarkKey,
  readMarkRow,
  statusKey,
  statusRow,
  tailKey,
  tailRow,
  userPurgeMarkKey,
  userPurgeMarkRow,
} from "../src/rows/local.ts";
import { machineToken } from "../src/tokens.ts";
import { ROW_CASES } from "./fixtures/rows.ts";

// 手元のマシンと手元の会話の操作・エンドポイント machine の要求と応答・db-local の行のキー・登録の token（#399 のスキーマの正本）。
// 値は作り物だけ

const AT = "2026-11-17T03:04:05.123Z";
const SHA = "a".repeat(64);
const FILE = "0123456789abcdef-0";
const MCH = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const USR = "usr_01935b4e-7c2a-7d10-8f3e-00000000b001";

function chunk(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    container_id: "host",
    session_id: "wrapper-1",
    role: "organizer",
    file_id: FILE,
    offset: 0,
    length: 3,
    sha256: SHA,
    prev_tail_sha256: "",
    read_at: AT,
    body: "AAAA",
    ...over,
  };
}

const gap = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  const { body: _body, ...rest } = chunk({ sha256: "", gap: true, gap_reason: "missing", ...over });
  return rest;
};

const status = (over: Record<string, unknown> = {}) => ({ container_id: "host", session_id: "wrapper-1", status: { schema: 1 }, read_at: AT, ...over });
const ok = (schema: z.ZodType, value: unknown): boolean => schema.safeParse(value).success;

describe("手元のマシンの操作の表の行", () => {
  it("足した行の経路が決まり、見本が形に合う", () => {
    expect(operationByRoute("/v1/local_messages/list")?.name).toBe("local_messages.list");
    expect(operationByRoute("/v1/local_sessions/list")?.name).toBe("local_sessions.list");
    expect(operationByRoute("/v1/machine_downloads/list")?.name).toBe("machine_downloads.list");
    expect(operationByRoute("/v1/machine/local_messages/create")?.name).toBe("machine.local_messages.create");
    expect(operationByName("machine.local_messages.create")?.endpoint).toBe("machine");
    for (const name of ["machine_downloads.list", "local_sessions.list", "local_messages.list", "machines.list", "machines.create"]) {
      const op = operationByName(name) as OperationDef;
      const examples = [...(op.examples?.normal ?? []), ...(op.examples?.edge ?? [])];
      expect(examples.length).toBeGreaterThan(0);
      for (const example of examples) expect([name, (op.result as z.ZodType).safeParse(example).success]).toEqual([name, true]);
    }
  });

  it("machines.create・delete は human_only で、list は違う。入力にチームの ID が無い", () => {
    expect(operationByName("machines.create")?.humanOnly).toBe("always");
    expect(operationByName("machines.delete")?.humanOnly).toBe("always");
    expect(operationByName("machines.list")?.humanOnly).toBe("never");
    expect(operationByName("machines.list")?.delegationKind).toBe("read");
    for (const name of ["machines.list", "machines.create", "machines.delete"]) {
      const op = operationByName(name) as OperationDef;
      expect(op.ownerOnly).toBe(false);
      expect(JSON.stringify(z.toJSONSchema(op.item as z.ZodType))).not.toContain("team_id");
    }
  });

  it("machines.create は token を 1 度だけ返し、上限の理由を持つ", () => {
    const op = operationByName("machines.create") as OperationDef;
    expect(op.onceOnly).toEqual(["item.token"]);
    expect(op.idempotencyKey).toBe(true);
    expect(itemReasonsOf(op).map((r) => [r.code, r.status])).toContainEqual(["machine_limit_reached", 409]);
  });

  it("local_messages.list は direction を省くと newer になり、limit は 50 まで", () => {
    const item = (operationByName("local_messages.list") as OperationDef).item as z.ZodType;
    const input = { machine_id: MCH, container_id: "host", session_id: "wrapper-1" };
    expect(item.parse(input)).toEqual({ ...input, direction: "newer" });
    expect(ok(item, { ...input, direction: "older" })).toBe(true);
    expect(ok(item, { ...input, direction: "sideways" })).toBe(false);
    expect(ok(item, { ...input, limit: LOCAL_MESSAGES_PAGE_MAX })).toBe(true);
    expect(ok(item, { ...input, limit: LOCAL_MESSAGES_PAGE_MAX + 1 })).toBe(false);
    expect(ok(item, { ...input, agent_id: "a1b2c3d4e5f6a7b8c" })).toBe(true);
  });

  it("local_sessions.list は container_id と session_id を両方か、どちらも渡さない", () => {
    const item = (operationByName("local_sessions.list") as OperationDef).item as z.ZodType;
    expect(ok(item, {})).toBe(true);
    expect(ok(item, { machine_id: MCH })).toBe(true);
    expect(ok(item, { container_id: "host", session_id: "wrapper-1" })).toBe(true);
    expect(ok(item, { session_id: "wrapper-1" })).toBe(false);
    expect(ok(item, { container_id: "host" })).toBe(false);
  });

  it("local_sessions.list の行は、本体とサブエージェントの会話の見本が形に合う", () => {
    const op = operationByName("local_sessions.list") as OperationDef;
    const items = (op.examples?.normal?.[0] as { items: Record<string, unknown>[] }).items;
    expect(items.some((row) => row["agent_id"] === null)).toBe(true);
    expect(items.some((row) => row["agent_id"] !== null && row["parent_file_id"] !== null && row["status"] === null)).toBe(true);
    expect(items.some((row) => (row["place"] as { kind: string }).kind === "container")).toBe(true);
  });

  it("範囲が空の委任が呼べる操作は 5 つで、どれも表にある読む操作", () => {
    expect([...LOCAL_READ_OPERATIONS]).toEqual(["machines.list", "local_sessions.list", "local_messages.list", "local_runs.list", "local_inputs.list"]);
    for (const name of LOCAL_READ_OPERATIONS) expect(OPERATIONS.find((o) => o.name === name)?.access).toBe("read");
  });
});

describe("chunkRequest", () => {
  it("本文のチャンクと欠落範囲のマーカーの並びが通る。role が conductor でも通る", () => {
    expect(ok(chunkRequest, { chunks: [chunk(), gap({ session_id: "wrapper-2", role: "conductor" })] })).toBe(true);
  });

  it("本文が 256 KB ちょうどで通り、超えると落ちる", () => {
    expect(base64DecodedLength(Buffer.alloc(CHUNK_LIMIT, 1).toString("base64"))).toBe(CHUNK_LIMIT);
    const exact = Buffer.alloc(CHUNK_LIMIT, 1).toString("base64");
    expect(ok(chunkItem, chunk({ length: CHUNK_LIMIT, body: exact }))).toBe(true);
    const over = Buffer.alloc(CHUNK_LIMIT + 1, 1).toString("base64");
    expect(ok(chunkItem, chunk({ length: CHUNK_LIMIT, body: over }))).toBe(false);
    expect(ok(chunkItem, chunk({ length: CHUNK_LIMIT + 1, body: over }))).toBe(false);
  });

  it("本文と gap の両方・どちらも無い・復号した長さと length の違いは落ちる", () => {
    expect(ok(chunkItem, { ...chunk(), gap: true, gap_reason: "missing" })).toBe(false);
    const { body: _b, ...none } = chunk();
    expect(ok(chunkItem, none)).toBe(false);
    expect(ok(chunkItem, chunk({ length: 4 }))).toBe(false);
  });

  it("gap に gap_reason が無いか知らない値なら落ちる。missing と paused は通る", () => {
    expect(ok(chunkItem, gap({ gap_reason: "paused" }))).toBe(true);
    const { gap_reason: _r, ...noReason } = gap();
    expect(ok(chunkItem, noReason)).toBe(false);
    expect(ok(chunkItem, gap({ gap_reason: "lost" }))).toBe(false);
  });

  it("チャンクが 16 個ちょうどで通り、17 個と同じ手元の会話の組が 2 つなら落ちる", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => chunk({ session_id: `wrapper-${i}` }));
    expect(ok(chunkRequest, { chunks: many(BATCH_MAX_CHUNKS) })).toBe(true);
    expect(ok(chunkRequest, { chunks: many(BATCH_MAX_CHUNKS + 1) })).toBe(false);
    expect(ok(chunkRequest, { chunks: [chunk(), chunk({ offset: 3, prev_tail_sha256: SHA })] })).toBe(false);
  });

  it("本文の合計が 1 MB ちょうどで通り、超えると落ちる", () => {
    const part = CHUNK_LIMIT;
    const chunks = (extra: number) => [
      ...Array.from({ length: 3 }, (_, i) => chunk({ session_id: `w-${i}`, length: part, body: Buffer.alloc(part, 1).toString("base64") })),
      chunk({ session_id: "w-last", length: part + extra, body: Buffer.alloc(part + extra, 1).toString("base64") }),
    ];
    expect(BATCH_BODY_LIMIT).toBe(4 * part);
    expect(ok(chunkRequest, { chunks: chunks(0) })).toBe(true);
    expect(ok(chunkRequest, { chunks: [...chunks(0), chunk({ session_id: "w-extra" })] })).toBe(false);
  });

  it("同じラッパーの本体とサブエージェントの会話のチャンクが 1 つずつなら通り、サブエージェントが 2 つなら落ちる", () => {
    const sub = (id: string) => chunk({ agent_id: id, parent_file_id: FILE, tool_use_id: "toolu_01", file_id: "fedcba9876543210-0" });
    expect(ok(chunkRequest, { chunks: [chunk(), sub("a1b2c3d4e5f6a7b8c")] })).toBe(true);
    expect(ok(chunkRequest, { chunks: [sub("a1b2c3d4e5f6a7b8c"), sub("a1b2c3d4e5f6a7b8c")] })).toBe(false);
    expect(ok(chunkRequest, { chunks: [sub("a1b2c3d4e5f6a7b8c"), sub("b1b2c3d4e5f6a7b8c")] })).toBe(true);
  });

  it("agent_id があって parent_file_id が無ければ落ちる", () => {
    expect(ok(chunkItem, chunk({ agent_id: "a1b2c3d4e5f6a7b8c" }))).toBe(false);
    expect(ok(chunkItem, chunk({ parent_file_id: FILE }))).toBe(false);
  });

  it("container_id が無いか形の外なら落ちる。host と開発コンテナの ID は通る", () => {
    const { container_id: _c, ...noContainer } = chunk();
    expect(ok(chunkItem, noContainer)).toBe(false);
    expect(ok(chunkItem, chunk({ container_id: "Bad#Id" }))).toBe(false);
    expect(ok(chunkItem, chunk({ container_id: "dev-1-a1b2c3" }))).toBe(true);
  });

  it("offset が 0 のときは prev_tail_sha256 が空で通り、空でなければ落ちる", () => {
    expect(ok(chunkItem, chunk({ offset: 0, prev_tail_sha256: "" }))).toBe(true);
    expect(ok(chunkItem, chunk({ offset: 0, prev_tail_sha256: SHA }))).toBe(false);
    expect(ok(chunkItem, chunk({ offset: 3, prev_tail_sha256: SHA }))).toBe(true);
  });

  it("status だけの要求（chunks が空）が通り、statuses が 16 個ちょうどで通る。17 個・両方が空は落ちる", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => status({ session_id: `wrapper-${i}` }));
    expect(ok(chunkRequest, { chunks: [], statuses: [status()] })).toBe(true);
    expect(ok(chunkRequest, { chunks: [], statuses: many(STATUS_BATCH_MAX) })).toBe(true);
    expect(ok(chunkRequest, { chunks: [], statuses: many(STATUS_BATCH_MAX + 1) })).toBe(false);
    expect(ok(chunkRequest, { chunks: [] })).toBe(false);
    expect(ok(chunkRequest, { chunks: [], statuses: [] })).toBe(false);
  });

  it("status は 4 KB ちょうどで通り、超えると落ちる。同じ組の status が 2 つなら落ちる", () => {
    const sized = (bytes: number) => {
      const base = JSON.stringify({ schema: 1, pad: "" }).length;
      return { schema: 1, pad: "x".repeat(bytes - base) };
    };
    expect(ok(chunkRequest, { chunks: [], statuses: [status({ status: sized(4096) })] })).toBe(true);
    expect(ok(chunkRequest, { chunks: [], statuses: [status({ status: sized(4097) })] })).toBe(false);
    expect(ok(chunkRequest, { chunks: [], statuses: [status(), status()] })).toBe(false);
    expect(ok(chunkRequest, { chunks: [], statuses: [status({ status: { schema: 2 } })] })).toBe(false);
  });
});

describe("chunkResponse・heartbeat・socket・collect", () => {
  it("応答は request_interval_seconds を持ち、値は 2 か 60", () => {
    const results = [{ result: "stored", next_offset: 3 }, { result: "offset_gap", expected_offset: 0 }, { result: "deferred" }];
    expect(ok(chunkResponse, { results, inputs: [], request_interval_seconds: 2 })).toBe(true);
    expect(ok(chunkResponse, { results, inputs: [], request_interval_seconds: 60 })).toBe(true);
    expect(ok(chunkResponse, { results, inputs: [], request_interval_seconds: 5 })).toBe(false);
    expect(ok(chunkResponse, { results, inputs: [] })).toBe(false);
    expect(ok(chunkResponse, { results: [{ result: "offset_gap" }], inputs: [], request_interval_seconds: 2 })).toBe(false);
    expect(ok(heartbeatResponse, { request_interval_seconds: 60, owner_name: "ops", socket_url: "wss://example.com" })).toBe(true);
    expect(ok(heartbeatResponse, {})).toBe(false);
  });

  const session = (container_id: string, session_id: string) => ({ container_id, ...(container_id === "host" ? {} : { container_name: "dev" }), session_id, name: "acme", role: "organizer", started_at: AT });
  const place = (container_id: string) => ({ container_id, container_name: "dev", state: "running", last_seen_at: AT });
  const heartbeat = (over: Record<string, unknown> = {}) => ({
    sessions: [session("host", "h1"), session("c1", "a"), session("c2", "b")],
    places: [place("c1"), place("c2")],
    statuses: [],
    paused: false,
    collector: "running",
    no_organizer: false,
    rejected_sessions: 0,
    key_storage: "secure_enclave",
    ...over,
  });

  it("ハートビートは、ホストと 2 つのコンテナの見本と、1 つの置き場に 3 つのセッションの見本が通る", () => {
    expect(ok(heartbeatRequest, heartbeat())).toBe(true);
    expect(ok(heartbeatRequest, heartbeat({ sessions: [session("c1", "a"), session("c1", "b"), session("c1", "c")], places: [place("c1")] }))).toBe(true);
  });

  it("ハートビートと会話の行は、会話の 4 つの状態と、状態の無い会話（前の版の nd ランタイム）を通し、知らない状態と時刻の無い状態を落とす", () => {
    const beat = (state?: unknown) => ok(heartbeatRequest, heartbeat({ sessions: [{ ...session("host", "h1"), ...(state === undefined ? {} : { state }) }] }));
    const row = (state?: unknown) => localSessionRow.safeParse({ ...ROW_CASES["local_session"]?.sample, ...(state === undefined ? {} : { state }) }).success;
    for (const check of [beat, row]) {
      expect(["asking", "working", "waiting", "ended"].map((kind) => check({ kind, at: AT }))).toEqual([true, true, true, true]);
      expect([check(), check({ kind: "lost", at: AT }), check({ kind: "ended" })]).toEqual([true, false, false]);
    }
  });

  it("paused が真で sessions・statuses が空で places の無い見本が通り、中身があれば落ちる", () => {
    const { places: _p, ...paused } = heartbeat({ paused: true, sessions: [] });
    expect(ok(heartbeatRequest, paused)).toBe(true);
    expect(ok(heartbeatRequest, { ...paused, places: [place("c1")] })).toBe(false);
    expect(ok(heartbeatRequest, { ...paused, sessions: [session("host", "h1")] })).toBe(false);
    expect(ok(heartbeatRequest, { ...paused, statuses: [status()] })).toBe(false);
    expect(ok(heartbeatRequest, { ...paused, runs: [] })).toBe(false);
  });

  it("places は 32 個ちょうどで通り、33 個・host・形の外の container_id は落ちる。statuses の 17 個も落ちる", () => {
    const places = (n: number) => Array.from({ length: n }, (_, i) => place(`c${i}`));
    expect(ok(heartbeatRequest, heartbeat({ places: places(32) }))).toBe(true);
    expect(ok(heartbeatRequest, heartbeat({ places: places(33) }))).toBe(false);
    expect(ok(heartbeatRequest, heartbeat({ places: [place("host")] }))).toBe(false);
    expect(ok(heartbeatRequest, heartbeat({ places: [place("Bad#Id")] }))).toBe(false);
    const statuses = Array.from({ length: 17 }, (_, i) => status({ session_id: `w${i}` }));
    expect(ok(heartbeatRequest, heartbeat({ statuses }))).toBe(false);
  });

  it("socketMessage は wake と input だけ", () => {
    expect(ok(socketMessage, { type: "wake" })).toBe(true);
    expect(ok(socketMessage, { type: "input" })).toBe(true);
    expect(ok(socketMessage, { type: "other" })).toBe(false);
  });

  it("collectRequest と collectResponse の見本が通る", () => {
    expect(ok(collectRequest, { op: "sweep", docker_ids: ["abc"], now: 1_767_000_000_000 })).toBe(true);
    expect(ok(collectRequest, { op: "collect", cursors: [{ container_id: "host", path: "/p", device: 1, inode: 2, offset: 0 }], max_bytes: BATCH_BODY_LIMIT })).toBe(true);
    expect(ok(collectResponse, { op: "collect", containers: [{ container_id: "c1", container_json: true, container_name: "dev", changed_at: 1 }], sessions: [], statuses: [{ container_id: "c1", session_id: "a", skipped: "too_large" }], reads: [] })).toBe(true);
    expect(ok(collectResponse, { op: "sweep", removed: ["c1"] })).toBe(true);
    expect(ok(collectRequest, { op: "collect", cursors: [], max_bytes: 1, changed_since: 0 })).toBe(true);
    const changed = { container_id: "c1", logs: [{ path: "/p.jsonl", size: 1, modified_at: 2, created_at: 0 }] };
    expect(ok(collectResponse, { op: "collect", containers: [], sessions: [], statuses: [], reads: [], changed_logs: [changed] })).toBe(true);
  });
});

describe("形の部品の型と定数", () => {
  it("部品の形が読め、読んだ値の型が使える", () => {
    const item: ChunkItem = chunkItem.parse(chunk());
    const request: ChunkRequest = chunkRequest.parse({ chunks: [item] });
    const stat: StatusItem = statusItem.parse(status());
    const hb: HeartbeatRequest = heartbeatRequest.parse({ sessions: [], paused: true, collector: "not_used", no_organizer: true, rejected_sessions: 0, key_storage: "file" });
    const hbRes: HeartbeatResponse = heartbeatResponse.parse({ request_interval_seconds: 2 });
    const res: ChunkResponse = chunkResponse.parse({ results: [], inputs: [], request_interval_seconds: 60 });
    const msg: SocketMessage = socketMessage.parse({ type: "wake" });
    const problem: MachineProblem = machineProblem.parse({ type: "about:blank", status: 429, reason: "storage_limit" });
    const req: CollectRequest = collectRequest.parse({ op: "sweep", docker_ids: [], now: 0 });
    const col: CollectResponse = collectResponse.parse({ op: "sweep", removed: [] });
    expect([request.chunks.length, stat.container_id, hb.paused, hbRes.request_interval_seconds, res.results.length, msg.type, problem.status, req.op, col.op]).toEqual([1, "host", true, 2, 0, "wake", 429, "sweep", "sweep"]);
    expect(ok(chunkEnvelope, { ...chunk(), body: undefined })).toBe(false);
    const { body: _body, ...envelope } = chunk();
    expect(ok(chunkEnvelope, envelope)).toBe(true);
    expect(ok(chunkResult, { result: "log_changed", expected_offset: 0 })).toBe(true);
    expect(ok(heartbeatSession, { container_id: "host", session_id: "w", name: "n", role: "conductor", started_at: AT })).toBe(true);
    expect(ok(heartbeatPlace, { container_id: "c1", container_name: null, state: "removed", last_seen_at: AT })).toBe(true);
    expect([requestIntervalSeconds.parse(2), requestIntervalSeconds.parse(60)]).toEqual([2, 60]);
    expect(TAIL_BYTES).toBe(4096);
    expect(RUNTIME_MIN_VERSION_HEADER).toBe("ND-Runtime-Min-Version");
  });
});

describe("machineProblem・版と上限の定数", () => {
  it("426 は min_version つきで、429 の 2 つの理由は min_version が無いと通る", () => {
    expect(ok(machineProblem, { type: "about:blank", status: 426, reason: "runtime_outdated", min_version: "1.0.0" })).toBe(true);
    expect(ok(machineProblem, { type: "about:blank", status: 429, reason: "request_limit" })).toBe(true);
    expect(ok(machineProblem, { type: "about:blank", status: 429, reason: "storage_limit" })).toBe(true);
    expect(ok(machineProblem, { type: "about:blank", status: 429, reason: "request_limit", min_version: "1.0.0" })).toBe(false);
    expect(ok(machineProblem, { type: "about:blank", status: 426, reason: "runtime_outdated" })).toBe(false);
    expect(ok(machineProblem, { type: "about:blank", status: 426, reason: "request_limit", min_version: "1.0.0" })).toBe(false);
  });

  it("ヘッダの名前と最小の版の既定", () => {
    expect(RUNTIME_VERSION_HEADER).toBe("ND-Runtime-Version");
    expect(ND_RUNTIME_MIN_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(STATUS_BATCH_MAX).toBe(16);
  });
});

describe("登録の token", () => {
  const secret = "A".repeat(42) + "_";
  it("ndfm_usr_….mch_….<秘密> が通り、チームの ID を持つ token は通らない。利用者とマシンの ID を持つ", () => {
    const token = `ndfm_${USR}.${MCH}.${secret}`;
    expect(machineToken.safeParse(token).success).toBe(true);
    expect(machineToken.safeParse(`ndfm_team_01935b4e-7c2a-7d10-8f3e-00000000a001.${MCH}.${secret}`).success).toBe(false);
    const [first, second] = token.slice("ndfm_".length).split(".");
    expect([first, second]).toEqual([USR, MCH]);
  });
});

describe("db-local のキーの関数", () => {
  const sample = (name: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({ ...ROW_CASES[name]?.sample, ...over });
  const session = (over: Record<string, unknown> = {}) => localSessionRow.parse(sample("local_session", over));
  const chunkOf = (over: Record<string, unknown> = {}) => chunkRow.parse(sample("chunk", over));

  it("見本の行からキーを作る", () => {
    const m = machineRow.parse(sample("machine"));
    const conn = connectionRow.parse(sample("connection"));
    const s = session();
    expect(machineKey(m)).toEqual({ pk: `USER#${m.user_id}`, sk: `MACHINE#${m.machine_id}` });
    expect(connectionKey(conn)).toEqual({ pk: `USER#${conn.user_id}`, sk: `CONNECTION#${conn.machine_id}` });
    expect(localSessionKey(s)).toEqual({ pk: `MACHINE#${s.machine_id}`, sk: "SESSION#host#wrapper-1" });
    expect(tailKey(tailRow.parse(sample("tail"))).sk).toBe(`TAIL#host#wrapper-1#${FILE}`);
    expect(purgeMarkKey(purgeMarkRow.parse(sample("purge_mark"))).sk).toBe("PURGE");
    expect(readMarkKey(readMarkRow.parse(sample("read_mark"))).sk).toBe("LOCAL_READ");
    expect(statusKey(statusRow.parse(sample("status"))).sk).toBe("STATUS#host#wrapper-1");
    expect(machineCountKey(machineCountRow.parse(sample("machine_count"))).sk).toBe("MACHINE_COUNT");
    expect(userPurgeMarkKey(userPurgeMarkRow.parse(sample("user_purge_mark"))).sk).toBe("PURGE_USER");
  });

  it("コンテナの ID だけが違う手元の会話のキーが違う", () => {
    expect(localSessionKey(session({ container_id: "c1" })).sk).not.toBe(localSessionKey(session({ container_id: "c2" })).sk);
  });

  it("サブエージェントの会話の行とチャンクの行が、同じラッパーの本体の後ろ、次のラッパーの行の前に並ぶ", () => {
    const keys = (id: string, agent?: string) => {
      const over = { session_id: id, ...(agent === undefined ? {} : { agent_id: agent }) };
      return { session: localSessionKey(session({ ...over, ...(agent === undefined ? {} : { parent_file_id: FILE }) })).sk ?? "", chunk: chunkKey(chunkOf(over)).sk ?? "" };
    };
    const a = keys("a");
    const aSub = keys("a", "x1");
    const next = keys("a-b");
    const ordered = [a.session, a.chunk, aSub.session, aSub.chunk, next.session];
    expect(ordered).toEqual([...ordered].sort());
    expect(aSub.chunk).toContain("#SUB#x1#CHUNK#");
    expect(a.chunk).toBe(`SESSION#host#a#CHUNK#${chunkSeqKey(1_767_000_000_000)}`);
  });

  it("ID が 64 字・コンテナの ID が host・連番が 16 桁で通り、# を含む ID は形の検査で落ちる", () => {
    const long = "a".repeat(64);
    const check = (over: Record<string, unknown>) => localSessionRow.safeParse(sample("local_session", over)).success;
    expect(check({ session_id: long, container_id: long })).toBe(true);
    expect(check({ container_id: "host" })).toBe(true);
    expect(chunkSeqKey(1_767_000_000_000)).toHaveLength(16);
    for (const bad of ["a#b", "a".repeat(65), ""]) expect(check({ session_id: bad })).toBe(false);
    expect(check({ container_id: "a#b" })).toBe(false);
    expect(check({ agent_id: "a#b", parent_file_id: FILE })).toBe(false);
    expect(check({ agent_id: "x".repeat(65), parent_file_id: FILE })).toBe(false);
    expect(check({ agent_id: "a.b", parent_file_id: FILE })).toBe(false);
    expect(agentId.safeParse("a.b").success).toBe(false);
  });

  it("連番が桁の外なら投げる", () => {
    expect(() => chunkSeqKey(-1)).toThrow(RangeError);
    expect(() => chunkSeqKey(10 ** 16)).toThrow(RangeError);
  });
});

describe("開発コンテナの設置の手順（data/nd-relay-container-setup.sh）", () => {
  const script = readFileSync(new URL("../data/nd-relay-container-setup.sh", import.meta.url), "utf8");

  it("コンテナの ID を 1 回だけ作り、アカウントごとの projects と container.json の名前を用意する", () => {
    expect(script.startsWith("#!/bin/sh")).toBe(true);
    expect(script).toContain('"$dir/accounts"');
    expect(script).toContain("container.json");
    expect(script).toContain('"name":"%s"');
  });
});

describe("会話ログの退避と復元（data/nd-relay-logs.sh）", () => {
  const script = fileURLToPath(new URL("../data/nd-relay-logs.sh", import.meta.url));
  let root: string;
  const run = (home: string, mode: string, input?: Buffer) =>
    spawnSync("sh", [script, mode], { env: { ...process.env, HOME: join(root, home) }, input });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nd-relay-logs-"));
    mkdirSync(join(root, "old"));
    mkdirSync(join(root, "new"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("リンク先の会話ログとアカウントだけの会話ログを退避し、新しいホームへ戻す", () => {
    const claude = join(root, "old/.claude");
    const accounts = join(claude, "ndf/accounts");
    mkdirSync(join(root, "elsewhere/p"), { recursive: true });
    mkdirSync(join(accounts, "a/projects/q"), { recursive: true });
    mkdirSync(join(accounts, "b"));
    writeFileSync(join(root, "elsewhere/p/1.jsonl"), "main");
    writeFileSync(join(accounts, "a/projects/q/2.jsonl"), "account");
    symlinkSync(join(root, "elsewhere"), join(claude, "projects"));
    symlinkSync(join(claude, "projects"), join(accounts, "b/projects"));

    const saved = run("old", "save");
    expect(saved.status).toBe(0);
    rmSync(join(root, "elsewhere"), { recursive: true });
    expect(run("new", "restore", saved.stdout).status).toBe(0);
    const restored = join(root, "new/.claude");
    expect(readFileSync(join(restored, "projects/p/1.jsonl"), "utf8")).toBe("main");
    expect(readFileSync(join(restored, "ndf/accounts/a/projects/q/2.jsonl"), "utf8")).toBe("account");
    // ~/.claude/projects へのリンクだったアカウントは、同じ会話ログを二重に入れない
    expect(existsSync(join(restored, "ndf/accounts/b"))).toBe(false);
  });

  it("会話ログが無ければ、空の控えを作らずに止まる", () => {
    const saved = run("old", "save");
    expect(saved.status).toBe(1);
    expect(saved.stdout).toHaveLength(0);
    expect(saved.stderr.toString()).toContain("会話ログがありません");
  });

  it("compose の手順は、退避してから作り直し、戻してから設置する", () => {
    const setup = readFileSync(new URL("../data/nd-relay-dev-compose-setup.sh", import.meta.url), "utf8");
    const at = ["sh save", "docker compose up", "sh restore", "nd-relay-container-setup.sh"].map((part) => setup.indexOf(part));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  // 手順の ( ) の後ろに && や || をつなぐと、中の set -e が効かず、退避に失敗しても作り直してしまう。
  // 手順は zsh にも貼り付けるので、既定でコメントを受け付けない zsh に合わせ、注意はここに書く
  describe.each(["sh", "bash"])("compose の手順を %s で打つ", (shell) => {
    // docker の代わりに、打たれた引数を記録し、FAIL_AT を含む呼び出しだけを失敗させる。
    // save は SAVED のファイルを、退避した中身として書き出す
    const compose = (failAt: string, saved: string) => {
      const bin = join(root, "bin");
      const log = join(root, "docker.log");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "docker"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_LOG"
if [ -n "$FAIL_AT" ]; then case "$*" in *"$FAIL_AT"*) exit 1 ;; esac; fi
case "$*" in
*" ps "*) echo old-container ;;
*" sh save") cat "$SAVED" ;;
esac
`,
        { mode: 0o755 },
      );
      const setup = fileURLToPath(new URL("../data/nd-relay-dev-compose-setup.sh", import.meta.url));
      const result = spawnSync(shell, [setup], {
        cwd: fileURLToPath(new URL("../data/", import.meta.url)),
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: root, DOCKER_LOG: log, FAIL_AT: failAt, SAVED: saved },
        input: "",
      });
      return { status: result.status, calls: readFileSync(log, "utf8"), backup: existsSync(join(root, "nd-relay-logs-dev.tar")) };
    };
    const tarFile = () => {
      const file = join(root, "saved.tar");
      expect(spawnSync("tar", ["-cf", file, "-C", root, "old"]).status).toBe(0);
      return file;
    };
    const brokenFile = () => {
      const file = join(root, "broken.tar");
      writeFileSync(file, "tar ではない中身");
      return file;
    };

    it("すべて成功すると、控えを残して作り直し、最後にシェルを開く", () => {
      const { status, calls, backup } = compose("", tarFile());
      expect(status).toBe(0);
      expect(backup).toBe(true);
      expect(calls).toContain("compose up -d dev");
      expect(calls.trimEnd().endsWith("compose exec dev bash")).toBe(true);
    });

    it.each([
      ["元のコンテナを調べられない", " ps ", tarFile],
      ["元のコンテナを起こせない", "compose start", tarFile],
      ["会話ログを退避できない", " sh save", tarFile],
      ["控えが tar として読めない", "", brokenFile],
    ])("%s ときは、控えを確定せず、コンテナを作り直さない", (_, failAt, saved) => {
      const { status, calls, backup } = compose(failAt, saved());
      expect(status).not.toBe(0);
      expect(backup).toBe(false);
      expect(calls).not.toContain("compose up");
    });

    it.each([
      ["作り直し", "compose up"],
      ["復元", " sh restore"],
      ["設置", " sh -s"],
    ])("%sに失敗したときは、控えを残し、シェルを開かずに止まる", (_, failAt) => {
      const { status, calls, backup } = compose(failAt, tarFile());
      expect(status).not.toBe(0);
      expect(backup).toBe(true);
      expect(calls).not.toContain("compose exec dev bash");
    });
  });
});

describe("開発コンテナの設置の見本（data/nd-relay-*）", () => {
  const doc = readFileSync(new URL("../../../docs/operations/nd-runtime-setup.md", import.meta.url), "utf8");

  it.each([
    "nd-relay-collector-run.sh",
    "nd-relay-collector.compose.yaml",
    "nd-relay-container-setup.sh",
    "nd-relay-dev-compose-setup.sh",
    "nd-relay-dev.compose.yaml",
    "nd-relay-devcontainer-restore.sh",
    "nd-relay-devcontainer-save.sh",
    "nd-relay-devcontainer.json",
    "nd-relay-logs.sh",
  ])("%s の中身が、運用の文書のコードブロックと同じ", (file) => {
    const blocks = [...doc.matchAll(/^```[a-z]+\n([\s\S]*?)^```$/gm)].map((m) => m[1]);
    expect(blocks).toContain(readFileSync(new URL(`../data/${file}`, import.meta.url), "utf8"));
  });
});
