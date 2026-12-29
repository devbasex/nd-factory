import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { machineCountCodec, type MachineRow } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { createMachineHandlers, machineTargetOf } from "../../src/modules/machines/index.ts";
import { bodyOf, heartbeatBody, machineRowNow, MCH as HARNESS_MCH, newEnv, OWNER as HARNESS_OWNER, register, send } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER_MCH, mission, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// 無くした・壊れた PC の切り離し（#2814。docs/nd-factory/pc-stop.md の「無くした・壊れた PC」）。表と接続は偽

const ME = human(OWNER);
const OFFLINE_MS = 601_000;

function setup() {
  const w = world({ encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }) });
  w.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, active: 2 }));
  const machine = (over: Partial<MachineRow> = {}) => w.machine(MCH, OWNER, { last_heartbeat_at: new Date(w.now.ms - OFFLINE_MS).toISOString(), ...over });
  machine();
  const row = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` });
  const detach = (principal = ME, machine_id: string = MCH) => w.call(principal, "machine_detaches.create", { machine_id, removal_kind: "compromised" });
  const secret = async (name: string, place: object): Promise<`sec_${string}`> => {
    const made = await w.call(ME, "secrets.create", { ...place, name, kind: "env", delivery: "always", description: "見本の用途", value: "example-value-1" });
    expect(made).toMatchObject({ ok: true });
    return made.item["secret_id"] as `sec_${string}`;
  };
  return { ...w, machine, row, detach, secret };
}

describe("machine_detaches.create", () => {
  it("オフラインの PC の登録を解除し、一覧から消す", async () => {
    const w = setup();
    expect(await w.detach()).toEqual({ ok: true, item: { machine_id: MCH, secret_names: [] } });
    expect(w.row()).toMatchObject({ state: "deleted", removal_kind: "compromised" });
    // 待っている承認の依頼は、この行を見た定期の処理が取り消す
    expect(w.table.row("local", { pk: `MACHINE#${MCH}`, sk: "PURGE" })).toMatchObject({ purge_pending: "1" });
    expect((await w.read(ME, "machines.list", {})).items.map((m) => m["machine_id"])).not.toContain(MCH);
    expect(await w.detach()).toEqual(refusal(404, "not_found"));
  });

  it("解除した PC の後の要求を 401 machine_deleted で断る", async () => {
    const e = await newEnv();
    const { token, nonce } = await register(e);
    e.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: HARNESS_OWNER, active: 1 }));
    e.table.seed("users", { pk: "COGNITO#acme-sub", sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: "acme-sub", user_id: HARNESS_OWNER, bound_auth_time: "2026-12-01T00:00:00.000Z" });
    e.clock.ms += OFFLINE_MS;
    const deps = {
      operations: OPERATIONS,
      handlers: createMachineHandlers({ ...e.deps, flags: { isOn: async () => true } }),
      scope: { seatsOf: async () => [], childOf: async () => null, projectsOfTeams: async () => [], projectOfTarget: async (op) => machineTargetOf(op), laneOf: async () => [], transferTargetOf: async () => null, isHumanOnlyItem: async () => false, isMissionClosedItem: async () => true },
      auth: {} as DispatchDeps["auth"],
      db: e.userDb,
      clock: e.deps.clock,
      log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}),
    } satisfies DispatchDeps;
    const principal = { kind: "human", userId: HARNESS_OWNER, cognitoSub: "acme-sub", sessionId: "acme-jti-1", boundAuthTime: "2026-12-01T00:00:00.000Z", authTime: 1 } as const;
    const result = await dispatch({ endpoint: "user", channel: "screen", operation: "machine_detaches.create", token: null, principal, items: [{ machine_id: HARNESS_MCH, removal_kind: "compromised", idempotency_key: uuid(1) }], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    expect(result).toMatchObject({ kind: "items", items: [{ ok: true }] });
    expect(machineRowNow(e)).toMatchObject({ state: "deleted" });
    const later = await send(e, { body: heartbeatBody(), token, nonce });
    expect(later.statusCode).toBe(401);
    expect(bodyOf(later)["reason"]).toBe("machine_deleted");
  });

  it.each<[string, Partial<MachineRow>]>([
    ["つながっている", { last_heartbeat_at: new Date(T0).toISOString() }],
    ["停止した", { state: "suspended" }],
    ["登録待ちの", { state: "pending" }],
  ])("%s PC は 409 で断り、何も変えない", async (_label, over) => {
    const w = setup();
    w.machine(over);
    const before = w.row();
    expect(await w.detach()).toEqual(refusal(409, "state_mismatch"));
    expect(w.row()).toEqual(before);
  });

  it("ほかの人の PC は 404、委任とミッションの証明は 403 で断る", async () => {
    const w = setup();
    expect(await w.detach(ME, MEMBER_MCH)).toEqual(refusal(404, "not_found"));
    for (const who of [delegation(OWNER), mission(OWNER)]) expect(await w.detach(who)).toMatchObject({ status: 403, reason: "human_only" });
    expect(w.row()).toMatchObject({ state: "online" });
  });

  it("フィーチャートグルが Off の間は 404 feature_disabled で断る", async () => {
    const w = setup();
    w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "machine_detach", on: false, updated_at: "2026-12-01T00:00:00.000Z" }));
    expect(await w.detach()).toEqual(refusal(404, "feature_disabled"));
    expect(w.row()).toMatchObject({ state: "online" });
  });

  it("渡したシークレットの名前だけを、重ねずに返す。渡した後に組から外したものも含み、渡していないものと値は含まない", async () => {
    const w = setup();
    const mine = await w.secret("ACME_MINE", { holder: "user", project_ids: [PRJ] });
    const project = await w.secret("ACME_PROJECT", { holder: "project", project_id: PRJ });
    const removed = await w.secret("ACME_REMOVED", { holder: "team", team_id: TEAM, project_ids: [] });
    await w.secret("ACME_UNUSED", { holder: "team", team_id: TEAM, project_ids: [PRJ] });
    w.session({ secret_ids: [mine, project], secrets_placed: { revision: 0, secret_ids: [project, removed] } });
    w.session({ session_id: `ses_${uuid(0x91)}`, state: "stopped", secret_ids: [project] });
    const { item } = await w.detach();
    expect(item["secret_names"]).toEqual(["ACME_MINE", "ACME_PROJECT", "ACME_REMOVED"]);
    expect(JSON.stringify(item)).not.toContain("example-value-1");
  });

  it("席を外れたチームの分は、名前も返さない", async () => {
    const w = setup();
    const mine = await w.secret("ACME_MINE", { holder: "user", project_ids: [PRJ] });
    const project = await w.secret("ACME_PROJECT", { holder: "project", project_id: PRJ });
    w.session({ secret_ids: [mine, project] });
    await w.unseat(TEAM, OWNER);
    expect((await w.detach()).item["secret_names"]).toEqual(["ACME_MINE"]);
  });

  it("ミッションのセッションがあれば、本人のアカウントのシークレットをすべて返す", async () => {
    const w = setup();
    w.machine({ runtime_features: ["account_secrets"] });
    await w.secret("ACME_MINE", { holder: "user", project_ids: [] });
    w.session({ session_id: SES, live_secrets: true, consultation: { theme_id: `thm_${uuid(0xc1)}`, web: true, mission: true } });
    expect((await w.detach()).item["secret_names"]).toEqual(["ACME_MINE"]);
  });
});
