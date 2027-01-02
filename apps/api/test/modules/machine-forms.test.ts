import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { machineCodec, machineCountCodec, type MachineRow } from "@nd-factory/contracts/rows/local";
import { machineProofCodec } from "@nd-factory/contracts/rows/local/machine-parts";
import type { Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import { cond, writeAtomically } from "@nd-factory/core/conditional-write";
import { dispatch, type DispatchDeps, type HttpResponse } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { createMachineHandlers, machineTargetOf } from "../../src/modules/machines/index.ts";
import { countedRequests, machineWrite } from "../../src/modules/machines/machine-form.ts";
import { buildRetire, commitMachineRequest, readEveryMachine, readMachine, sha256Hex } from "../../src/modules/machines/rows.ts";
import { noticeSilentMachines } from "../../src/modules/machines/storage-alerts.ts";
import { remainingOf } from "../../src/modules/users/move.ts";
import { fakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { bodyOf, type Env, heartbeatBody, INCARNATION, isCheckRead, machineKeyOf, storedMachine, machineRowOf, MCH, newEnv, NOW, OWNER, register, send, serverNonceOf } from "./machine-harness.ts";
import { joinStored, splitStored } from "./machine-split.ts";

// マシンの行の前の形（版 1）と新しい形（版 2）の読み書き（#3571。issues/3522/design.md の決定 1・2・8）

const MIN = 60_000;
const BOUND_AT = "2026-12-01T00:00:00.000Z";
const ME: Principal = { kind: "human", userId: OWNER, cognitoSub: "acme-sub", sessionId: "acme-jti-1", boundAuthTime: BOUND_AT, authTime: Date.parse(BOUND_AT) / 1000 };
const isoOf = (ms: number) => new Date(ms).toISOString();

// 前の形のまま: 新しい形を読めない安定版の人の PC。要求では移らない。前の形: 次の要求で移る PC
const FORMS = ["前の形のまま", "前の形", "新しい形"] as const;
type Form = (typeof FORMS)[number];
const MOVED = ["token_sha256", "server_nonce", "recent_jtis", "rate_window_start", "rate_window_count", "last_heartbeat_at", "clock_skew_seconds", "free_memory_bytes", "storage", "stored_bytes_by_day", "status_keys"];

// 新しい形のマシンだけが持つ行。proof の行は、どちらの形にもある
const splitRowsOf = (e: Env) => e.table.rows("local").filter((row) => /^(MACHINE_(AUTH|PULSE|BYTES)#|BEFORE$)/.test(String(row["sk"])));
const seedProof = (e: Env, jti: string, received_ms: number) => e.table.seed("local", writeRow(machineProofCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id: MCH, proof_sha256: sha256Hex(jti), received_ms, expire_at: 1_900_000_000 }));
const authOf = (e: Env) => e.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE_AUTH#${MCH}` });
const localRows = (e: Env) => new Map(e.table.rows("local").map((row) => [`${String(row["pk"])}/${String(row["sk"])}`, row]));

/** online のマシンを form で置き、続けて要求を送る PC */
async function pc(form: Form, machine: Partial<MachineRow> = {}) {
  const e = await newEnv({ machine, keepsWhole: form === "前の形のまま" });
  let last = (await register(e)).response;
  let token = String(bodyOf(last)["token"]);
  if (form === "前の形") joinStored(e.table, machineKeyOf());
  const request = async (path: string, body: object, over: { jti?: string; nonce?: string } = {}): Promise<HttpResponse> => {
    const response = await send(e, { path: `/v1/machine/${path}`, body, token, nonce: serverNonceOf(last), ...over });
    if (serverNonceOf(response) !== "") last = response;
    const replied = response.statusCode === 200 ? bodyOf(response)["token"] : undefined;
    if (typeof replied === "string") token = replied;
    return response;
  };
  return { e, request, beat: (over: Record<string, unknown> = {}, more: { jti?: string } = {}) => request("heartbeats/create", heartbeatBody(over), more), inputs: (more: { jti?: string } = {}) => request("local_inputs/list", {}, more) };
}

const userDeps = (e: Env) =>
  ({
    operations: OPERATIONS,
    handlers: createMachineHandlers(e.deps),
    scope: { seatsOf: async () => [], projectsOfTeams: async () => [], projectOfTarget: async (op) => machineTargetOf(op), laneOf: async () => [], transferTargetOf: async () => null, isHumanOnlyItem: async () => false, isMissionClosedItem: async () => true },
    auth: {} as DispatchDeps["auth"],
    db: e.userDb,
    clock: e.deps.clock,
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}),
  }) satisfies DispatchDeps;

async function call(e: Env, operation: string, item: object): Promise<Record<string, unknown>> {
  e.table.seed("users", { pk: "COGNITO#acme-sub", sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: "acme-sub", user_id: OWNER, bound_auth_time: BOUND_AT });
  const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal: ME, items: [item], requestId: "req-1", remainingMs: () => 10_000 }, userDeps(e));
  return (result.kind === "items" ? result.items[0] : result) as unknown as Record<string, unknown>;
}

const listOf = async (e: Env) => {
  const listed = await call(e, "machines.list", {});
  expect(listed["ok"]).toBe(true);
  return listed["items"] as Record<string, unknown>[];
};

const storageOf = (free: number) => ({ stage: "normal", reasons: [], kind: "docker_desktop_mac", free_bytes: free, total_bytes: 500_000_000_000, forecast_seconds: null, top: [{ name: "outside", bytes: 300_000_000_000 }], measured_at: isoOf(NOW) });
const place = (id: string, state: string, atMs: number) => ({ container_id: id, container_name: `acme-${id}`, state, last_seen_at: isoOf(atMs) });
const richBeat = (atMs: number, free: number) => ({
  collector: "running",
  places: [place("dev-a", "running", atMs), place("dev-b", "stopped", NOW - MIN), place("dev-c", "running", atMs)],
  containers: { state: "ready", free_memory_bytes: free, sessions: [] },
  storage: storageOf(free),
});

/** 照合がマシンを読んだ直後に、1 度だけ work を挟む */
function afterMachineRead(e: Env, work: () => Promise<unknown>): void {
  const { get } = e.userDb;
  Object.assign(e.userDb, {
    get: async (...args: Parameters<typeof get>) => {
      const row = await get(...args);
      if (isCheckRead(args[1].sk, row)) {
        Object.assign(e.userDb, { get });
        await work();
      }
      return row;
    },
  });
}

const splitKindsOf = (e: Env) => splitRowsOf(e).map((row) => String(row["sk"]).split("#")[0]).sort();
const valuesOf = async (e: Env) => {
  const { split: _split, version: _version, recent_jtis: _jtis, status_keys: _keys, ...values } = (await readMachine(e.userDb, OWNER as never, MCH as never))!;
  return values;
};

describe("前の形で保存済みのマシンを移す", () => {
  const OLD = { stored_bytes_by_day: { "2026-12-11": 30 }, status_keys: { "dev-0#talk-1": NOW } };

  it("次の要求で、マシンの行と分けた行を 1 回の確定で移し、分けた列をマシンの行に残さない", async () => {
    const { e, beat, inputs } = await pc("前の形", OLD);
    await beat(richBeat(NOW, 1_000));
    joinStored(e.table, machineKeyOf());
    expect([storedMachine(e)?.["schema_version"], splitRowsOf(e)]).toEqual([1, []]);
    const sent = e.table.transactions.length;
    expect((await inputs()).statusCode).toBe(200);
    const kinds = e.table.transactions.slice(sent).map((items) => items.map(({ key }) => key.sk?.split("#")[0]));
    const moving = kinds.filter((items) => items.includes("MACHINE"));
    expect(moving).toEqual([expect.arrayContaining(["MACHINE", "MACHINE_AUTH", "MACHINE_PULSE", "MACHINE_BYTES", "BEFORE"])]);
    const row = storedMachine(e) ?? {};
    expect(row).toMatchObject({ schema_version: 2, state: "online", name: "acme-pc" });
    expect(MOVED.filter((column) => column in row)).toEqual([]);
    expect(splitKindsOf(e)).toEqual(["BEFORE", "MACHINE_AUTH", "MACHINE_BYTES", "MACHINE_PULSE"]);
  });

  it("移す前と後で、どの値も変わらない", async () => {
    const { e, beat } = await pc("前の形", OLD);
    await beat(richBeat(NOW, 1_000));
    joinStored(e.table, machineKeyOf());
    const before = await valuesOf(e);
    const machine = (await readMachine(e.userDb, OWNER as never, MCH as never))!;
    expect((await writeAtomically(e.userDb, machineWrite(machine, []))).ok).toBe(true);
    expect(storedMachine(e)).toMatchObject({ schema_version: 2 });
    expect(await valuesOf(e)).toEqual(before);
  });

  it("要求の外でマシンの行だけを変えるときも、同じ確定で移す", async () => {
    const { e } = await pc("前の形", OLD);
    const before = await valuesOf(e);
    const writes = machineWrite((await readMachine(e.userDb, OWNER as never, MCH as never))!, [{ kind: "set", path: "runtime_auto_update", value: false }]);
    expect((await writeAtomically(e.userDb, writes)).ok).toBe(true);
    expect(storedMachine(e)).toMatchObject({ schema_version: 2 });
    expect(await valuesOf(e)).toEqual({ ...before, runtime_auto_update: false });
  });

  it("移す書き込みが確定しなければ前の形のまま残り、次の要求で移る", async () => {
    const { e, inputs } = await pc("前の形", OLD);
    // 控えた proof の行は、後の確定が外れても残る
    const rows = () => [...localRows(e)].filter(([key]) => !key.startsWith("PROOF#"));
    const before = rows();
    const { db } = e.deps;
    const { transactWrite } = db;
    Object.assign(db, { transactWrite: async (items: Parameters<typeof transactWrite>[0]) => transactWrite(items.map((item) => (item.key.sk?.startsWith("MACHINE_BYTES#") === true ? { ...item, condition: cond.exists("pk") } : item))) });
    expect((await inputs()).statusCode).not.toBe(200);
    expect(rows()).toEqual(before);
    Object.assign(db, { transactWrite });
    expect((await inputs()).statusCode).toBe(200);
    expect(storedMachine(e)).toMatchObject({ schema_version: 2 });
    expect(splitKindsOf(e)).toEqual(["BEFORE", "MACHINE_AUTH", "MACHINE_BYTES", "MACHINE_PULSE"]);
  });

  it("読んだ後に並んだ書き込みがあれば、移さずに断る", async () => {
    const { e } = await pc("前の形");
    const machine = (await readMachine(e.userDb, OWNER as never, MCH as never))!;
    e.table.seed("local", { ...storedMachine(e), version: machine.version + 1 });
    const before = localRows(e);
    expect((await writeAtomically(e.userDb, machineWrite(machine, [], "fail"))).ok).toBe(false);
    expect(localRows(e)).toEqual(before);
  });
});

describe("新しい形で書く", () => {
  it("新しく登録したマシンは、作った時も最初のハートビートの後も新しい形である", async () => {
    const e = await newEnv();
    const created = await call(e, "machines.create", { fingerprint: e.key.jkt, name: "acme-new", idempotency_key: "0193a1b2-0000-7000-8000-000000000001" });
    const { machine_id, token } = created["item"] as { machine_id: string; token: string };
    const formOf = () => {
      const row = storedMachine(e, machine_id) ?? {};
      return [row["schema_version"], row["state"], MOVED.filter((column) => column in row)];
    };
    const auth = () => e.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE_AUTH#${machine_id}` });
    expect(formOf()).toEqual([2, "pending", []]);
    expect(auth()).toMatchObject({ token_sha256: { retired: [] }, request_counts: [] });
    expect((await send(e, { token, body: heartbeatBody({}, e.key) })).statusCode).toBe(200);
    expect(formOf()).toEqual([2, "online", []]);
    expect(auth()).toMatchObject({ request_counts: [{ count: 1 }] });
  });

  it("新しい形のマシンは、続けて要求を受けても新しい形のままで、分けた列をマシンの行へ戻さない", async () => {
    const { e, beat, inputs, request } = await pc("新しい形");
    e.clock.ms = NOW + MIN;
    expect((await beat(richBeat(NOW + MIN, 2_000))).statusCode).toBe(200);
    expect((await inputs()).statusCode).toBe(200);
    expect((await request("runtime_updates/create", {})).statusCode).toBe(200);
    const row = storedMachine(e) ?? {};
    expect(row).toMatchObject({ schema_version: 2, state: "online", collector_state: "running" });
    expect(MOVED.filter((column) => column in row)).toEqual([]);
    expect((row["places"] as Record<string, unknown>[]).map((p) => "last_seen_at" in p)).toEqual([false, true, false]);
    expect(await readMachine(e.userDb, OWNER as never, MCH as never)).toMatchObject({ last_heartbeat_at: isoOf(NOW + MIN), free_memory_bytes: 2_000, places: richBeat(NOW + MIN, 0).places });
  });

  it.each(["前の形", "新しい形"] as const)("%sのマシンは、間が空いてつながり直したら、接続が切れていた間を残す。間が空かなければ残さない（#3606）", async (form) => {
    const { e, beat } = await pc(form);
    const lost = async () => (await readMachine(e.userDb, OWNER as never, MCH as never))?.disconnections;
    e.clock.ms = NOW + MIN;
    expect((await beat(richBeat(e.clock.ms, 2_000))).statusCode).toBe(200);
    expect(await lost()).toBeUndefined();
    e.clock.ms = NOW + 20 * MIN;
    expect((await beat(richBeat(e.clock.ms, 2_000))).statusCode).toBe(200);
    expect(await lost()).toEqual([{ from: isoOf(NOW + 2.5 * MIN), to: isoOf(NOW + 20 * MIN) }]);
  });

  it("新しい形のマシンが受けた本文の量は、保存した量の行にだけ書く", async () => {
    const { e } = await pc("新しい形");
    const machine = (await readMachine(e.userDb, OWNER as never, MCH as never))!;
    const set = { stored_bytes_by_day: { "2026-12-11": 30 } };
    const version = storedMachine(e)?.["version"];
    expect(await commitMachineRequest(e.userDb, machine, { jti: "bytes", iat: 0, nextServerNonce: "n", tokenUse: "current" }, { nowMs: NOW, expectState: "online", set, moves: true, rotation: "promote", advanceNonce: true })).toBe("ok");
    expect(e.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE_BYTES#${MCH}` })).toMatchObject(set);
    expect(storedMachine(e)?.["version"]).toBe(version);
    expect(await readMachine(e.userDb, OWNER as never, MCH as never)).toMatchObject(set);
  });

  it("様子の行が持つ値だけが変わったハートビートは、マシンの行を書かない", async () => {
    const { e, beat } = await pc("新しい形");
    await beat(richBeat(NOW, 1_000));
    const before = storedMachine(e);
    const sent = e.table.transactions.length;
    e.clock.ms = NOW + MIN;
    const response = await beat(richBeat(NOW + MIN, 5_000));
    expect(response.statusCode).toBe(200);
    expect(storedMachine(e)).toEqual(before);
    const machineRows = e.table.transactions.slice(sent).flat().filter(({ table, key }) => table === "local" && (key.pk === `USER#${OWNER}` || key.pk.startsWith("PROOF#")));
    expect(machineRows.map(({ key }) => (key.pk.startsWith("PROOF#") ? "PROOF" : key.sk?.split("#")[0])).sort()).toEqual(["MACHINE_AUTH", "MACHINE_PULSE", "PROOF"]);
    expect(e.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE_PULSE#${MCH}` })).toMatchObject({ last_heartbeat_at: isoOf(NOW + MIN), free_memory_bytes: 5_000, storage: { free_bytes: 5_000 }, places_seen_at: isoOf(NOW + MIN) });
  });

  it("新しい形でも、様子の行に無い値が変わったハートビートは、マシンの行を書く", async () => {
    const { e, beat } = await pc("新しい形");
    await beat({ collector: "running" });
    expect((await beat({ collector: "docker_unavailable" })).statusCode).toBe(200);
    expect(storedMachine(e)).toMatchObject({ schema_version: 2, collector_state: "docker_unavailable" });
  });
});

describe("マシンの一覧", () => {
  const OTHER = `${MCH.slice(0, -1)}2`;

  it("前の形・新しい形・混ざった状態で、同じ内容が読める", async () => {
    const { e, beat } = await pc("前の形", { stored_bytes_by_day: { "2026-12-10": 700, "2026-12-11": 30 } });
    expect((await beat(richBeat(NOW, 1_000))).statusCode).toBe(200);
    joinStored(e.table, machineKeyOf());
    const other = machineRowOf(e.key, "acme-other", { machine_id: OTHER, state: "online", name: "acme-other", last_heartbeat_at: isoOf(NOW - 20 * MIN), places: [place("dev-z", "running", NOW - 20 * MIN) as never] });
    e.table.seed("local", writeRow(machineCodec, other));
    const whole = await listOf(e);
    expect(whole).toHaveLength(2);
    expect(whole).toContainEqual(expect.objectContaining({ machine_id: MCH, state: "online", free_memory_bytes: 1_000, storage: storageOf(1_000) }));
    splitStored(e.table, machineKeyOf());
    expect(storedMachine(e)).toMatchObject({ schema_version: 2 });
    expect(await listOf(e)).toEqual(whole);
    splitStored(e.table, machineKeyOf(OTHER));
    expect(await listOf(e)).toEqual(whole);
  });

  it("移した後に同じハートビートを受けても、前の形と同じ一覧になる", async () => {
    const [whole, split] = await Promise.all(
      FORMS.map(async (form) => {
        const { e, beat } = await pc(form);
        for (const minute of [1, 2]) {
          e.clock.ms = NOW + minute * MIN;
          expect((await beat({ ...richBeat(e.clock.ms, minute * 1_000), places: richBeat(e.clock.ms, 0).places.slice(minute - 1) })).statusCode).toBe(200);
        }
        return (await listOf(e)).map(({ fingerprint: _key, ...row }) => row);
      }),
    );
    expect(split).toEqual(whole);
  });

  it("結果整合の読みで照合の行がまだ見えなければ、強整合で読み直す", async () => {
    const { e } = await pc("新しい形");
    const hidden = (row: Readonly<Record<string, unknown>>) => String(row["sk"]).startsWith("MACHINE_AUTH#");
    const { get, query } = e.userDb;
    Object.assign(e.userDb, {
      get: async (...args: Parameters<typeof get>) => (!args[2] && args[1].sk?.startsWith("MACHINE_AUTH#") === true ? null : get(...args)),
      query: async (...args: Parameters<typeof query>) => {
        const page = await query(...args);
        return args[2].consistent ? page : { ...page, items: page.items.filter((row) => !hidden(row)) };
      },
    });
    expect(await readEveryMachine(e.userDb, OWNER as never, false)).toHaveLength(1);
    expect(await readMachine(e.userDb, OWNER as never, MCH as never, false)).toMatchObject({ machine_id: MCH });
  });
});

describe.each(FORMS)("同じ要求の使い回しを断る守り（%s）", (form) => {
  it("同じ proof の 2 回目を 600 秒の間断り、過ぎたら断らない", async () => {
    const { e, inputs } = await pc(form);
    expect((await inputs({ jti: "again" })).statusCode).toBe(200);
    e.clock.ms = NOW + 600_000 - 1;
    const replay = await inputs({ jti: "again" });
    expect([replay.statusCode, bodyOf(replay)["reason"]]).toEqual([401, "dpop_replayed"]);
    e.clock.ms = NOW + 600_000;
    expect((await inputs({ jti: "again" })).statusCode).toBe(200);
  });

  it("控えが前の列（移した後は、写した行）だけにある proof も、proof の行だけにある proof も断る", async () => {
    const { e, inputs } = await pc(form, { recent_jtis: [`${NOW - 1_000}:column-only`] });
    seedProof(e, "row-only", NOW - 1_000);
    for (const jti of ["column-only", "row-only"]) {
      const replay = await inputs({ jti });
      expect([jti, replay.statusCode, bodyOf(replay)["reason"]]).toEqual([jti, 401, "dpop_replayed"]);
    }
    expect((await inputs({ jti: "fresh" })).statusCode).toBe(200);
  });

  it("照らした後に同じ proof の行ができていれば、確定しない", async () => {
    const { e } = await pc(form);
    const commit = async (nowMs: number) => commitMachineRequest(e.userDb, (await readMachine(e.userDb, OWNER as never, MCH as never))!, { jti: "late", iat: 0, nextServerNonce: "n", tokenUse: "current" }, { nowMs, expectState: "online", moves: true, rotation: "promote", advanceNonce: true });
    seedProof(e, "late", NOW);
    expect(await commit(NOW + 599_999)).toBe("conflict");
    expect(await commit(NOW + 600_000)).toBe("ok");
  });

  it("並んで届いた同じ proof は、片方だけを通す", async () => {
    const { inputs } = await pc(form);
    const statuses = (await Promise.all([inputs({ jti: "twin" }), inputs({ jti: "twin" })])).map(({ statusCode }) => statusCode);
    // 断り方は、2 つ目が照らす前に 1 つ目が確定したか（401）、後か（409）で変わる
    expect(statuses.sort()).toEqual([200, expect.toBeOneOf([401, 409])]);
  });

  it("後の確定が外れた要求の proof も、もう一度は通さない", async () => {
    const { e, inputs } = await pc(form);
    const { transactWrite, writeOne } = e.userDb;
    const isProof = (key: { readonly pk: string }) => key.pk.startsWith("PROOF#");
    Object.assign(e.userDb, {
      transactWrite: async (items: Parameters<typeof transactWrite>[0]) => transactWrite(items.map((item) => ({ ...item, condition: cond.eq("pk", "none") }))),
      writeOne: async (item: Parameters<typeof writeOne>[0]) => writeOne(isProof(item.key) ? item : { ...item, condition: cond.eq("pk", "none") }),
    });
    expect((await inputs({ jti: "burned" })).statusCode).toBe(409);
    Object.assign(e.userDb, { transactWrite, writeOne });
    const replay = await inputs({ jti: "burned" });
    expect([replay.statusCode, bodyOf(replay)["reason"]]).toEqual([401, "dpop_replayed"]);
  });

  it("600 秒に 450 件を受けた後の要求でマシンを止める", async () => {
    const recent_jtis = Array.from({ length: 448 }, (_, i) => `${NOW - 590_000 + i * 1_000}:old-${i}`);
    const { e, inputs } = await pc(form, { recent_jtis });
    expect((await inputs()).statusCode).toBe(200);
    const stopped = await inputs();
    expect([stopped.statusCode, bodyOf(stopped)["reason"]]).toEqual([401, "machine_suspended"]);
    expect(storedMachine(e)).toMatchObject({ state: "suspended", suspend_reason: "token_reused" });
  });

  it("600 秒より前に受けた分は数えない", async () => {
    const recent_jtis = Array.from({ length: 449 }, (_, i) => `${NOW - 11 * MIN - i}:old-${i}`);
    const { inputs } = await pc(form, { recent_jtis });
    expect((await inputs()).statusCode).toBe(200);
    expect((await inputs()).statusCode).toBe(200);
  });

  it("読んだ後に止めたマシンの要求を通さない", async () => {
    const { e, inputs } = await pc(form);
    e.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, active: 1 }));
    afterMachineRead(e, async () => {
      const machine = (await readMachine(e.table.db, OWNER as never, MCH as never))!;
      expect((await writeAtomically(e.table.db, buildRetire(machine, "compromised", NOW))).ok).toBe(true);
    });
    const response = await inputs();
    expect([response.statusCode, bodyOf(response)["reason"]]).toEqual([401, "machine_deleted"]);
  });

  it("操作の記録を書けなければ、一緒に確定するマシンの行の変更も残らない", async () => {
    const { e, request } = await pc(form);
    e.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, active: 1 }));
    const { transactWrite } = e.userDb;
    let refused = 0;
    Object.assign(e.userDb, {
      transactWrite: async (items: Parameters<typeof transactWrite>[0]) => {
        refused += items.filter(({ table }) => table === "audit").length;
        return transactWrite(items.map((item) => (item.table === "audit" ? { ...item, condition: cond.exists("pk") } : item)));
      },
    });
    // 前の形のマシンは、値を変えずに移すところまでは進む。控えた proof の行も残る
    const rest = () => [...localRows(e)].filter(([key]) => !/^PROOF#|\/MACHINE(_AUTH|_PULSE|_BYTES)?#/.test(key));
    const before = [await valuesOf(e), rest()];
    expect((await request("registrations/delete", {})).statusCode).not.toBe(200);
    expect(refused).toBeGreaterThan(0);
    expect([await valuesOf(e), rest()]).toEqual(before);
    Object.assign(e.userDb, { transactWrite });
    expect((await request("registrations/delete", {})).statusCode).toBe(200);
    expect(storedMachine(e)).toMatchObject({ state: "deleted" });
  });
});

describe("前の形のまま書く間の proof の控え", () => {
  it("前の列と proof の行の両方に書き、新しい形の行を作らない", async () => {
    const { e, inputs } = await pc("前の形のまま");
    expect((await inputs({ jti: "both" })).statusCode).toBe(200);
    expect(storedMachine(e)?.["recent_jtis"]).toContain(`${NOW}:both`);
    expect(localRows(e).has(`PROOF#${MCH}/${sha256Hex("both")}`)).toBe(true);
    expect([storedMachine(e)?.["schema_version"], splitRowsOf(e)]).toEqual([1, []]);
  });

  it("書き足さなくなった状態の行の一覧を外し、古い一覧で置き場を数えない", async () => {
    const { e, inputs } = await pc("前の形のまま");
    e.table.seed("local", { ...storedMachine(e), status_keys: { "dev-0#talk-1": NOW } } as never);
    expect((await inputs()).statusCode).toBe(200);
    expect(storedMachine(e)).toMatchObject({ schema_version: 1 });
    expect(storedMachine(e)).not.toHaveProperty("status_keys");
  });
});

describe("新しい形だけの守り", () => {
  it("前の列だけに控えた proof を、移した直後も断り、期限を過ぎたら断らない", async () => {
    const { e, inputs } = await pc("前の形");
    e.table.seed("local", { ...storedMachine(e), recent_jtis: [`${NOW - 1_000}:before-move`] });
    expect((await inputs()).statusCode).toBe(200);
    expect(storedMachine(e)).toMatchObject({ schema_version: 2 });
    const replay = await inputs({ jti: "before-move" });
    expect([replay.statusCode, bodyOf(replay)["reason"]]).toEqual([401, "dpop_replayed"]);
    const before = e.table.row("local", { pk: `PROOF#${MCH}`, sk: "BEFORE" });
    expect(Number(before?.["expire_at"]) * 1000).toBeGreaterThanOrEqual(NOW - 1_000 + 600_000);
    e.clock.ms = NOW - 1_000 + 600_000;
    expect((await inputs({ jti: "before-move" })).statusCode).toBe(200);
  });

  it("proof の行は 600 秒より前に消えない期限を持つ", async () => {
    const { e, inputs } = await pc("新しい形");
    e.clock.ms = NOW + 999;
    await inputs();
    const proof = e.table.rows("local").find((row) => String(row["pk"]).startsWith("PROOF#") && row["sk"] !== "BEFORE");
    expect(Number(proof?.["expire_at"]) * 1000).toBeGreaterThanOrEqual(NOW + 999 + 600_000);
  });

  it("state を変える書き込みは、照合の行の版も上げる", async () => {
    const { e } = await pc("新しい形");
    const version = Number(authOf(e)?.["version"]);
    const machine = (await readMachine(e.userDb, OWNER as never, MCH as never))!;
    e.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, active: 1 }));
    expect((await writeAtomically(e.userDb, buildRetire(machine, "no_longer_used", NOW))).ok).toBe(true);
    expect(authOf(e)?.["version"]).toBe(version + 1);
    expect(storedMachine(e)).toMatchObject({ schema_version: 2, state: "deleted" });
  });

  it("関数の時計が前の書き手より遅れていても、要求の数を落とさない", async () => {
    const { e, inputs } = await pc("新しい形");
    e.clock.ms = NOW + MIN;
    await inputs();
    e.clock.ms = NOW;
    await inputs();
    expect((authOf(e)?.["request_counts"] as { count: number }[]).map(({ count }) => count)).toEqual([1, 2]);
  });

  it("過ぎた分の数をまとめても、600 秒の数を少なく数えず、2 秒ごとに要求を送り続ける PC を止めない", () => {
    let counts: ReturnType<typeof countedRequests> = [];
    const received: number[] = [];
    for (let at = NOW; at < NOW + 40 * MIN; at += 2_000) {
      counts = countedRequests(counts, at);
      received.push(at);
      const actual = received.filter((ms) => ms > at - 600_000).length;
      const counted = counts.filter(({ minute_start }) => minute_start + MIN > at - 600_000).reduce((sum, { count }) => sum + count, 0);
      expect(counted).toBeGreaterThanOrEqual(actual);
      expect(counted).toBeLessThan(450);
      expect(counts.length).toBeLessThanOrEqual(5);
    }
  });

  it("途絶えの知らせは、並んだハートビートがあれば出さない", async () => {
    const { e, beat } = await pc("新しい形");
    await beat({ storage: { ...storageOf(1_000), stage: "stop", reasons: ["free"] } });
    const notices = e.table.rows("notices").length;
    e.clock.ms = NOW + 16 * MIN;
    const sweep = () => noticeSilentMachines({ db: e.userDb, clock: createClock(() => e.clock.ms), log: createLogger({ request_id: "-", fn: "test", endpoint: "scheduled" }, () => {}) }, [{ user_id: OWNER, machine_id: MCH }], () => false);
    afterMachineRead(e, async () => e.table.seed("local", { ...authOf(e), version: Number(authOf(e)?.["version"]) + 1 }));
    await sweep();
    expect(e.table.rows("notices")).toHaveLength(notices);
    await sweep();
    expect(e.table.rows("notices")).toHaveLength(notices + 1);
  });
});

describe("ログインを移すときの残り", () => {
  it.each(["MACHINE_AUTH", "MACHINE_PULSE", "MACHINE_BYTES"])("%s の行が 1 つでも残っていれば、PC が残っていると返す", async (kind) => {
    const table = fakeTable();
    table.seed("local", { pk: `USER#${OWNER}`, sk: `${kind}#${MCH}` });
    expect(await remainingOf(table.db, OWNER as never, { idp: "google", subject: "none" })).toEqual(["machines"]);
  });
});
