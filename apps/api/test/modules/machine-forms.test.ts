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
import { buildRetire, commitMachineRequest, readEveryMachine, readMachine, sha256Hex } from "../../src/modules/machines/rows.ts";
import { noticeSilentMachines } from "../../src/modules/machines/storage-alerts.ts";
import { remainingOf } from "../../src/modules/users/move.ts";
import { fakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { bodyOf, type Env, heartbeatBody, INCARNATION, machineKeyOf, machineRowNow, machineRowOf, MCH, newEnv, NOW, OWNER, register, send, serverNonceOf } from "./machine-harness.ts";
import { splitStatusKeys, splitStored } from "./machine-split.ts";

// マシンの行の前の形（版 1）と新しい形（版 2）の読み書き（#3571。issues/3522/design.md の決定 1・2・8）

const MIN = 60_000;
const BOUND_AT = "2026-12-01T00:00:00.000Z";
const ME: Principal = { kind: "human", userId: OWNER, cognitoSub: "acme-sub", sessionId: "acme-jti-1", boundAuthTime: BOUND_AT, authTime: Date.parse(BOUND_AT) / 1000 };
const isoOf = (ms: number) => new Date(ms).toISOString();

const FORMS = ["前の形", "新しい形"] as const;
type Form = (typeof FORMS)[number];
const MOVED = ["token_sha256", "server_nonce", "recent_jtis", "rate_window_start", "rate_window_count", "last_heartbeat_at", "clock_skew_seconds", "free_memory_bytes", "storage", "stored_bytes_by_day"];

// 前の形のマシンが書かない行。proof の行は、どちらの形でも書く
const splitRowsOf = (e: Env) => e.table.rows("local").filter((row) => /^(MACHINE_(AUTH|PULSE|BYTES)#|STATUS_KEYS$|BEFORE$)/.test(String(row["sk"])));
const seedProof = (e: Env, jti: string, received_ms: number) => e.table.seed("local", writeRow(machineProofCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id: MCH, proof_sha256: sha256Hex(jti), received_ms, expire_at: 1_900_000_000 }));
const authOf = (e: Env) => e.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE_AUTH#${MCH}` });
const localRows = (e: Env) => new Map(e.table.rows("local").map((row) => [`${String(row["pk"])}/${String(row["sk"])}`, row]));

/** online のマシンを form で置き、続けて要求を送る PC */
async function pc(form: Form, machine: Partial<MachineRow> = {}) {
  const e = await newEnv({ machine });
  let last = (await register(e)).response;
  let token = String(bodyOf(last)["token"]);
  if (form === "新しい形") splitStored(e.table, machineKeyOf());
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

/** マシンの行を読んだ直後に、1 度だけ work を挟む */
function afterMachineRead(e: Env, work: () => Promise<unknown>): void {
  const { get } = e.userDb;
  Object.assign(e.userDb, {
    get: async (...args: Parameters<typeof get>) => {
      const row = await get(...args);
      if (args[1].sk?.startsWith("MACHINE#") === true) {
        Object.assign(e.userDb, { get });
        await work();
      }
      return row;
    },
  });
}

describe("読んだ形のまま書く", () => {
  it("前の形で保存済みのマシンは前の形のまま書き、新しい形の行を作らない", async () => {
    const { e, beat, inputs } = await pc("前の形");
    expect((await beat(richBeat(NOW, 1_000))).statusCode).toBe(200);
    expect((await inputs()).statusCode).toBe(200);
    expect(machineRowNow(e)).toMatchObject({ schema_version: 1, last_heartbeat_at: isoOf(NOW), free_memory_bytes: 1_000, token_sha256: expect.any(Object), recent_jtis: expect.arrayContaining([expect.any(String)]) });
    expect(splitRowsOf(e)).toEqual([]);
  });

  it("新しく登録したマシンは、作った時も最初のハートビートの後も前の形で、新しい形の行を作らない", async () => {
    const e = await newEnv();
    const created = await call(e, "machines.create", { fingerprint: e.key.jkt, name: "acme-new", idempotency_key: "0193a1b2-0000-7000-8000-000000000001" });
    const { machine_id, token } = created["item"] as { machine_id: string; token: string };
    expect(machineRowNow(e, machine_id)).toMatchObject({ schema_version: 1, state: "pending" });
    expect((await send(e, { token, body: heartbeatBody({}, e.key) })).statusCode).toBe(200);
    expect(machineRowNow(e, machine_id)).toMatchObject({ schema_version: 1, state: "online", recent_jtis: [expect.any(String)] });
    expect(splitRowsOf(e)).toEqual([]);
  });

  it("新しい形のマシンは、続けて要求を受けても新しい形のままで、分けた列をマシンの行へ戻さない", async () => {
    const { e, beat, inputs, request } = await pc("新しい形");
    e.clock.ms = NOW + MIN;
    expect((await beat(richBeat(NOW + MIN, 2_000))).statusCode).toBe(200);
    expect((await inputs()).statusCode).toBe(200);
    expect((await request("runtime_updates/create", {})).statusCode).toBe(200);
    const row = machineRowNow(e) ?? {};
    expect(row).toMatchObject({ schema_version: 2, state: "online", collector_state: "running" });
    expect(MOVED.filter((column) => column in row)).toEqual([]);
    expect((row["places"] as Record<string, unknown>[]).map((p) => "last_seen_at" in p)).toEqual([false, true, false]);
    expect(await readMachine(e.userDb, OWNER as never, MCH as never)).toMatchObject({ last_heartbeat_at: isoOf(NOW + MIN), free_memory_bytes: 2_000, places: richBeat(NOW + MIN, 0).places });
  });

  it("新しい形のマシンが受けた本文の量は、保存した量の行にだけ書く", async () => {
    const { e } = await pc("新しい形");
    const machine = (await readMachine(e.userDb, OWNER as never, MCH as never))!;
    const set = { stored_bytes_by_day: { "2026-12-11": 30 } };
    const version = machineRowNow(e)?.["version"];
    expect(await commitMachineRequest(e.userDb, machine, { jti: "bytes", iat: 0, nextServerNonce: "n", tokenUse: "current" }, { nowMs: NOW, expectState: "online", set, rotation: "promote", advanceNonce: true })).toBe("ok");
    expect(e.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE_BYTES#${MCH}` })).toMatchObject(set);
    expect(machineRowNow(e)?.["version"]).toBe(version);
    expect(await readMachine(e.userDb, OWNER as never, MCH as never)).toMatchObject(set);
  });

  it("様子の行が持つ値だけが変わったハートビートは、マシンの行を書かない", async () => {
    const { e, beat } = await pc("新しい形");
    await beat(richBeat(NOW, 1_000));
    const before = machineRowNow(e);
    const sent = e.table.transactions.length;
    e.clock.ms = NOW + MIN;
    const response = await beat(richBeat(NOW + MIN, 5_000));
    expect(response.statusCode).toBe(200);
    expect(machineRowNow(e)).toEqual(before);
    const machineRows = e.table.transactions.slice(sent).flat().filter(({ table, key }) => table === "local" && (key.pk === `USER#${OWNER}` || key.pk.startsWith("PROOF#")));
    expect(machineRows.map(({ key }) => (key.pk.startsWith("PROOF#") ? "PROOF" : key.sk?.split("#")[0])).sort()).toEqual(["MACHINE_AUTH", "MACHINE_PULSE", "PROOF"]);
    expect(e.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE_PULSE#${MCH}` })).toMatchObject({ last_heartbeat_at: isoOf(NOW + MIN), free_memory_bytes: 5_000, storage: { free_bytes: 5_000 }, places_seen_at: isoOf(NOW + MIN) });
  });

  it("新しい形でも、様子の行に無い値が変わったハートビートは、マシンの行を書く", async () => {
    const { e, beat } = await pc("新しい形");
    await beat({ collector: "running" });
    expect((await beat({ collector: "docker_unavailable" })).statusCode).toBe(200);
    expect(machineRowNow(e)).toMatchObject({ schema_version: 2, collector_state: "docker_unavailable" });
  });
});

describe("マシンの一覧", () => {
  const OTHER = `${MCH.slice(0, -1)}2`;

  it("前の形・新しい形・混ざった状態で、同じ内容が読める", async () => {
    const { e, beat } = await pc("前の形", { stored_bytes_by_day: { "2026-12-10": 700, "2026-12-11": 30 } });
    expect((await beat(richBeat(NOW, 1_000))).statusCode).toBe(200);
    const other = machineRowOf(e.key, "acme-other", { machine_id: OTHER, state: "online", name: "acme-other", last_heartbeat_at: isoOf(NOW - 20 * MIN), places: [place("dev-z", "running", NOW - 20 * MIN) as never] });
    e.table.seed("local", writeRow(machineCodec, other));
    const whole = await listOf(e);
    expect(whole).toHaveLength(2);
    expect(whole).toContainEqual(expect.objectContaining({ machine_id: MCH, state: "online", free_memory_bytes: 1_000, storage: storageOf(1_000) }));
    splitStored(e.table, machineKeyOf());
    expect(machineRowNow(e)).toMatchObject({ schema_version: 2 });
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
    const machine = (await readMachine(e.userDb, OWNER as never, MCH as never))!;
    const commit = (nowMs: number) => commitMachineRequest(e.userDb, machine, { jti: "late", iat: 0, nextServerNonce: "n", tokenUse: "current" }, { nowMs, expectState: "online", rotation: "promote", advanceNonce: true });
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

  it("600 秒に 450 件を受けた後の要求でマシンを止める", async () => {
    const recent_jtis = Array.from({ length: 448 }, (_, i) => `${NOW - 590_000 + i * 1_000}:old-${i}`);
    const { e, inputs } = await pc(form, { recent_jtis });
    expect((await inputs()).statusCode).toBe(200);
    const stopped = await inputs();
    expect([stopped.statusCode, bodyOf(stopped)["reason"]]).toEqual([401, "machine_suspended"]);
    expect(machineRowNow(e)).toMatchObject({ state: "suspended", suspend_reason: "token_reused" });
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
    const before = localRows(e);
    expect((await request("registrations/delete", {})).statusCode).not.toBe(200);
    expect(refused).toBeGreaterThan(0);
    expect(localRows(e)).toEqual(before);
    Object.assign(e.userDb, { transactWrite });
    expect((await request("registrations/delete", {})).statusCode).toBe(200);
    expect(machineRowNow(e)).toMatchObject({ state: "deleted" });
  });
});

describe("前の形で受けた proof の控え", () => {
  it("前の列と proof の行の両方に、同じトランザクションで書く", async () => {
    const { e, inputs } = await pc("前の形");
    expect((await inputs({ jti: "both" })).statusCode).toBe(200);
    expect(machineRowNow(e)?.["recent_jtis"]).toContain(`${NOW}:both`);
    const keys = e.table.transactions.at(-1)?.map(({ key }) => `${key.pk}/${key.sk}`);
    expect(keys).toEqual(expect.arrayContaining([`USER#${OWNER}/MACHINE#${MCH}`, `PROOF#${MCH}/${sha256Hex("both")}`]));
  });
});

describe("状態の行のキー", () => {
  const status = (id: string) => ({ container_id: "dev-a", session_id: id, status: { schema: 1, updated_at: isoOf(NOW) }, read_at: isoOf(NOW) });

  it("分けた行に置いたマシンでは、届いた状態のキーを分けた行へ足し、マシンの行へ戻さない", async () => {
    const { e, beat } = await pc("新しい形", { status_keys: { "dev-a#talk-1": NOW - MIN } });
    splitStatusKeys(e.table, machineKeyOf());
    expect((await beat({ statuses: [status("talk-2")] })).statusCode).toBe(200);
    expect(e.table.row("local", { pk: `MACHINE#${MCH}`, sk: "STATUS_KEYS" })).toMatchObject({ version: 2, status_keys: { "dev-a#talk-1": NOW - MIN, "dev-a#talk-2": NOW } });
    expect(machineRowNow(e)).not.toHaveProperty("status_keys");
  });

  it("状態が届かないハートビートは、分けた行を読まない", async () => {
    const { e, beat } = await pc("新しい形");
    splitStatusKeys(e.table, machineKeyOf());
    expect((await beat()).statusCode).toBe(200);
    expect(e.table.reads.filter(({ key }) => key.sk === "STATUS_KEYS")).toEqual([]);
  });
});

describe("新しい形だけの守り", () => {
  it("移す前に受けた proof を、移した後も断る", async () => {
    const { e, inputs } = await pc("前の形");
    expect((await inputs({ jti: "before-move" })).statusCode).toBe(200);
    splitStored(e.table, machineKeyOf());
    const replay = await inputs({ jti: "before-move" });
    expect([replay.statusCode, bodyOf(replay)["reason"]]).toEqual([401, "dpop_replayed"]);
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
    expect(machineRowNow(e)).toMatchObject({ schema_version: 2, state: "deleted" });
  });

  it("関数の時計が前の書き手より遅れていても、要求の数を落とさない", async () => {
    const { e, inputs } = await pc("新しい形");
    e.clock.ms = NOW + MIN;
    await inputs();
    e.clock.ms = NOW;
    await inputs();
    expect((authOf(e)?.["request_counts"] as { count: number }[]).map(({ count }) => count)).toEqual([1, 2]);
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
