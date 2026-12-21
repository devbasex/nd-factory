import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec, type MachineStopMark } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { beforeEach, describe, expect, it } from "vitest";
import { createMachineHandlers, machineTargetOf } from "../../src/modules/machines/index.ts";
import { bodyOf, type Env, heartbeatBody, machineRowNow, MCH, newEnv, OWNER, register, send, serverNonceOf } from "./machine-harness.ts";

// PC を休ませる・戻す（#1769。docs/nd-factory/pc-stop.md）。フロントの 2 つの操作と、ハートビートでの受け渡しを、同じ表の上で通して確かめる。表と接続は偽

const SUB = "acme-sub-1";
const BOUND_AT = "2026-12-01T00:00:00.000Z";
const FEATURES = "runtime_update,machine_stop";
const human: Principal = { kind: "human", userId: OWNER, cognitoSub: SUB, sessionId: "acme-jti-1", boundAuthTime: BOUND_AT, authTime: Date.parse(BOUND_AT) / 1000 };
const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";

const mark = (over: Partial<MachineStopMark> = {}): MachineStopMark => ({ kind: "rest", generation: 7, stopped_at: "2026-12-21T03:30:00.000Z", from: "front", sessions: [SES], phase: "stopped", left: [], ...over });

async function setup() {
  const e: Env = await newEnv();
  e.table.seed("users", { pk: `COGNITO#${SUB}`, sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: SUB, user_id: OWNER, bound_auth_time: BOUND_AT });
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: createMachineHandlers(e.deps),
    scope: { seatsOf: async () => [], projectsOfTeams: async () => [], projectOfTarget: async (op) => machineTargetOf(op), laneOf: async () => [], transferTargetOf: async () => null, isHumanOnlyItem: async () => false },
    auth: { cognito: null, webhookSecret: null, clock: e.deps.clock, readers: { userOfSubject: async () => null, sessionRevocation: async () => null, cognitoIdentity: async () => null, delegation: async () => null, touchDelegation: async () => {}, machine: async () => null } },
    db: e.userDb,
    clock: e.deps.clock,
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}),
  };
  let key = 0;
  const call = async (operation: string, item: object, principal: Principal = human) => {
    key += 1;
    const keyed = operation === "machines.list" ? item : { ...item, idempotency_key: `0193a000-0000-7000-8000-${String(key).padStart(12, "0")}` };
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal, items: [keyed], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    return result.kind === "items" ? (result.items[0] as Record<string, unknown>) : (result as unknown as Record<string, unknown>);
  };
  let { token, nonce } = await register(e);
  const heartbeat = async (over: Record<string, unknown> = {}, features: string = FEATURES) => {
    const response = await send(e, { path: "/v1/machine/heartbeats/create", body: heartbeatBody(over), token, nonce, version: "0.9.0", features });
    nonce = serverNonceOf(response) || nonce;
    const replied = bodyOf(response);
    if (typeof replied["token"] === "string") token = replied["token"];
    return { status: response.statusCode, body: replied };
  };
  const at = {
    e,
    heartbeat,
    rest: (item: object = {}, principal: Principal = human) => call("machine_stops.create", { machine_id: MCH, ...item }, principal),
    start: (generation: number, principal: Principal = human) => call("machine_starts.create", { machine_id: MCH, generation }, principal),
    view: async (principal: Principal = human) => ((await call("machines.list", {}, principal))["items"] as Record<string, unknown>[])[0]?.["stop"] as Record<string, unknown>,
  };
  await heartbeat();
  return at;
}

let at: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  at = await setup();
});

describe("休ませる", () => {
  it("押すと指示が残り、次のハートビートで PC に渡り、PC が受けたと返したら消える", async () => {
    expect(await at.view()).toEqual({ supported: true, mark: null, progress: null, wanted: null });
    expect(await at.rest()).toEqual({ ok: true, item: { machine_id: MCH } });
    expect(await at.view()).toMatchObject({ wanted: "rest" });
    const handed = (await at.heartbeat()).body["stop_wanted"] as Record<string, unknown>;
    expect(handed).toMatchObject({ kind: "rest", force: false });
    // 受けたと返すまでは、毎回渡す
    expect((await at.heartbeat()).body["stop_wanted"]).toEqual(handed);
    const stopping = mark({ phase: "stopping" });
    const progress = { sessions: [{ session_id: SES, step: "push", git: "git push", commits: 2 }], failed: false };
    expect((await at.heartbeat({ stop: stopping, stop_progress: progress, stop_taken: handed["order_id"] })).body).not.toHaveProperty("stop_wanted");
    expect(await at.view()).toEqual({ supported: true, mark: stopping, progress, wanted: null });
    expect(machineRowNow(at.e)).not.toHaveProperty("stop_wanted");
  });

  it("今すぐ止めるは、止めている途中でも新しい指示にし、同じ指示を重ねない", async () => {
    await at.rest();
    const first = (await at.heartbeat()).body["stop_wanted"] as Record<string, unknown>;
    // 受ける前にもう一度押しても、同じ指示のまま
    await at.rest();
    expect((await at.heartbeat()).body["stop_wanted"]).toEqual(first);
    await at.heartbeat({ stop: mark({ phase: "stopping" }), stop_taken: first["order_id"] });
    expect(await at.rest({ force: true })).toMatchObject({ ok: true });
    expect((await at.heartbeat({ stop: mark({ phase: "stopping" }) })).body["stop_wanted"]).toMatchObject({ kind: "rest", force: true });
  });

  it("休ませ終えた PC にはもう指示を残さず、止まらなかったコンテナがあれば、もう一度休ませられる", async () => {
    await at.heartbeat({ stop: mark() });
    expect(await at.rest()).toMatchObject({ ok: true });
    expect(machineRowNow(at.e)).not.toHaveProperty("stop_wanted");
    await at.heartbeat({ stop: mark({ left: ["nd-collector"] }) });
    expect(await at.rest()).toMatchObject({ ok: true });
    expect(await at.view()).toMatchObject({ wanted: "rest" });
  });

  it("オフラインの PC にも指示を残し、つながったときに渡す", async () => {
    at.e.clock.ms += 3_600_000;
    expect(await at.rest()).toMatchObject({ ok: true });
    expect((await at.heartbeat()).body["stop_wanted"]).toMatchObject({ kind: "rest" });
  });

  it("押すと、つないでいる PC を起こす", async () => {
    at.e.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: "8e2b5f7d-a042-4b6e-8d9f-3c5a7b9d1e4f", user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: BOUND_AT, expire_at: Math.floor(at.e.clock.ms / 1000) + 3600 }));
    await at.rest();
    expect(at.e.connections.posted).toEqual([{ connectionId: "conn-1", data: JSON.stringify({ type: "stop" }) }]);
  });
});

describe("印の写し", () => {
  it("印の付いたハートビートは写しを行に置き、印の無いハートビートは写しを消す", async () => {
    await at.heartbeat({ stop: mark() });
    expect(await at.view()).toMatchObject({ mark: mark(), progress: null });
    await at.heartbeat();
    expect(await at.view()).toEqual({ supported: true, mark: null, progress: null, wanted: null });
    expect(machineRowNow(at.e)).not.toHaveProperty("stop");
  });
});

describe("戻す", () => {
  it("休ませ終えていて、押したときの世代が写しと同じときだけ受け、PC に世代を付けて渡す", async () => {
    expect(await at.start(7)).toMatchObject({ ok: false, status: 409, reason: "state_mismatch" });
    await at.heartbeat({ stop: mark() });
    expect(await at.start(6)).toMatchObject({ ok: false, status: 409, reason: "state_mismatch" });
    expect(await at.start(7)).toEqual({ ok: true, item: { machine_id: MCH } });
    expect(await at.view()).toMatchObject({ wanted: "start" });
    expect((await at.heartbeat({ stop: mark() })).body["stop_wanted"]).toMatchObject({ kind: "start", generation: 7 });
  });
});

describe("断る", () => {
  it("休ませる操作を受けられない版は、どちらの操作も runtime_outdated で断り、一覧の supported を偽にする", async () => {
    await at.heartbeat({}, "runtime_update");
    expect(await at.view()).toMatchObject({ supported: false });
    expect(await at.rest()).toMatchObject({ ok: false, status: 409, reason: "runtime_outdated" });
    await at.heartbeat({ stop: mark() }, "runtime_update");
    expect(await at.start(7)).toMatchObject({ ok: false, status: 409, reason: "runtime_outdated" });
  });

  it("ほかの人のマシンと、手元のマシンを範囲に選んでいない委任は 404 で、選んだ委任は休ませられる", async () => {
    const other: Principal = { ...human, userId: "usr_01890a5d-ac96-774b-bcce-0000000000ff", cognitoSub: "acme-sub-2" };
    at.e.table.seed("users", { pk: "COGNITO#acme-sub-2", sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: "acme-sub-2", user_id: other.userId, bound_auth_time: BOUND_AT });
    expect(await at.rest({}, other)).toMatchObject({ ok: false, status: 404 });
    const delegated = (localMachines: boolean): Principal => ({ kind: "delegation", userId: OWNER, delegationId: "dlg_01890a5d-ac96-774b-bcce-000000000009" as never, scope: { projectIds: ["prj_01890a5d-ac96-774b-bcce-000000000004" as never], operations: "run", ...(localMachines ? { localMachines } : {}) }, clientName: "acme-agent" });
    expect(await at.rest({}, delegated(false))).toMatchObject({ ok: false, status: 404 });
    expect(await at.rest({}, delegated(true))).toMatchObject({ ok: true });
  });
});
