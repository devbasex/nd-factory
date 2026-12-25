import { createHash } from "node:crypto";
import { connectorProofPlain, connectorProofsResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorAppCodec, connectorConnectionCodec, connectorConnectionKey, type ConnectorConnectionRow, connectorLimitCodec, type ConnectorLimitRow } from "@nd-factory/contracts/rows/connectors";
import { machineCodec, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { projectCodec, type ProjectRow } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { createLogger } from "@nd-factory/core/log";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { MACHINE_API_GRANTS } from "../../../../packages/contracts/test/fixtures/machine-tables.ts";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { readConnectorCaller, readUsableConnector } from "../../src/modules/local/connector-proofs.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { bodyOf, HEARTBEAT_PATH, heartbeatBody, machineRowNow, NOW, newEnv, register, send } from "./machine-harness.ts";
import { INC, MCH, MCH2, MEMBER, MEMBER_MCH, OTHER_TEAM, OWNER, PRJ, SES, TEAM, uuid, world } from "./world.ts";

// コネクタの証明の発行と、呼び出しごとの確かめ（docs/nd-factory/connectors.md の「コネクタの証明」）。
// マシンの経路と確かめの部品を、同じ偽の表の上で動かす

const AT = "2026-12-11T00:00:00.000Z";
const HOUR = 3_600_000;
const CNN = `cnn_${uuid(0x61)}` as const;
const CAP = `cap_${uuid(0x62)}` as const;
const base = { schema_version: 1, version: 1, incarnation: INC } as const;

async function setup({ on = ["connectors", "connectors.notion"], hasTable = true }: { on?: readonly string[]; hasTable?: boolean } = {}) {
  const w = world();
  const e = await newEnv();
  for (const name of ["teams", "projects"] as const) for (const row of w.table.rows(name)) e.table.seed(name, row);
  for (const name of on) e.table.seed("saas", writeRow(globalFlagCodec, { ...base, name, on: true, updated_at: AT }));
  const session = (over: Partial<SessionContainerRow> = {}) => {
    w.session({ created_at: AT, ...over });
    e.table.seed("local", w.table.row("local", { pk: `MACHINE#${over.machine_id ?? MCH}`, sk: `CONTAINER#${SES}` })!);
  };
  session();
  const connection = (over: Partial<ConnectorConnectionRow> = {}) =>
    e.table.seed("connectors", writeRow(connectorConnectionCodec, { ...base, connection_id: CNN, holder_id: OWNER, connector: "notion", app: { kind: "auto", client_id: "client-1" }, access: "write", state: "connected", connected_at: AT, updated_at: AT, ...over }));
  connection();
  const limit = (value: ConnectorLimitRow["limit"], team: string = TEAM) => e.table.seed("connectors", writeRow(connectorLimitCodec, { ...base, holder_id: team, connector: "notion", limit: value, updated_by: OWNER, updated_at: AT }));

  const lines: string[] = [];
  const db = hasTable ? e.deps.db : grantedDb(e.table.db, { ...MACHINE_API_GRANTS, connectors: [] });
  const handler = createMachineHandler({ ...e.deps, db, logFor: (context) => createLogger(context, (line) => lines.push(line)) }, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null }));
  const { token, nonce: first } = await register(e);
  let nonce = first;
  const post = async (path: string, body: object) => {
    const response = await send({ ...e, handler }, { path, body, token, nonce });
    nonce = response.headers["DPoP-Nonce"] ?? nonce;
    return response;
  };
  const key = await createOpeningKey("connector-proof");
  const ask = (over: object = {}) => post("/v1/machine/connector_proofs/create", { session_id: SES, generation: 1, public_key: key.publicKey, ...over });
  const sealedOf = async () => connectorProofsResponse.parse(bodyOf(await ask())).sealed;
  const issue = async () => connectorProofPlain.parse(JSON.parse(await key.open((await sealedOf())!)));

  const flags = featureFlagsOf(e.userDb, w.clock, w.log);
  const caller = (proof: string) => readConnectorCaller(e.userDb, flags, proof, e.clock.ms);
  // 中継が呼び出しのたびに行う確かめ。証明 → コネクタの順
  const call = async (proof: string, connector = "notion") => {
    const found = await caller(proof);
    return found === null ? "proof_refused" : readUsableConnector(e.userDb, flags, found, connector);
  };
  const proofs = () => e.table.rows("connectors").filter((row) => row["sk"] === "PROOF");
  const audits = () => e.table.rows("audit").filter((row) => row["operation"] === "machine.connector_proofs.create");
  const machine = (over: Partial<MachineRow>) => e.table.seed("local", writeRow(machineCodec, { ...(machineRowNow(e) as MachineRow), ...over }));
  const project = (over: Partial<ProjectRow>) => e.table.seed("projects", writeRow(projectCodec, { ...(e.table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" }) as ProjectRow), ...over }));
  const leaveSeat = () => e.table.remove("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${OWNER}` });
  return { e, lines, session, connection, limit, post, ask, sealedOf, issue, caller, call, proofs, audits, machine, project, leaveSeat };
}

describe("コネクタの証明の発行", () => {
  it("動いているセッションに、1 時間の証明を包んで返し、ハッシュの行だけを置く", async () => {
    const t = await setup();
    const { proof, expires_at } = await t.issue();
    expect(Date.parse(expires_at)).toBe(NOW + HOUR);
    expect(t.proofs()).toMatchObject([{ proof_sha256: createHash("sha256").update(proof).digest("hex"), user_id: OWNER, session_id: SES, machine_id: MCH, session_started_at: AT, expires_at }]);
    expect(t.audits()).toMatchObject([{ target_ids: expect.arrayContaining([SES]), result: { outcome: "ok", reasons: [] } }]);
    expect(await t.caller(proof)).toEqual({ userId: OWNER, sessionId: SES, projectId: PRJ, teamId: TEAM });
  });

  it("証明の平文は、応答・表の行・操作の記録・ログのどれにも出ない", async () => {
    const t = await setup();
    const key = await createOpeningKey("connector-proof");
    const response = await t.ask({ public_key: key.publicKey });
    const { proof } = connectorProofPlain.parse(JSON.parse(await key.open(connectorProofsResponse.parse(bodyOf(response)).sealed!)));
    await t.call(proof);
    expect(JSON.stringify([response, t.e.table.rows("connectors"), t.e.table.rows("local"), t.e.table.rows("audit"), t.lines])).not.toContain(proof);
  });

  it("相手の token の行があっても読まず、応答・確かめの結果・操作の記録・ログのどれにも出ない", async () => {
    const t = await setup();
    const { pk } = connectorConnectionKey({ holder_id: OWNER, connection_id: CNN });
    t.e.table.seed("connectors", { pk, sk: `VALUE#${CNN}`, ciphertext: "example-peer-token" });
    const response = await t.ask();
    const result = await t.call((await t.issue()).proof);
    expect(result).toMatchObject({ ok: true });
    expect(JSON.stringify([response, result, t.e.table.rows("audit"), t.lines])).not.toContain("example-peer-token");
  });

  it("別の用途の鍵では、包んだ証明を開けない", async () => {
    const t = await setup();
    const key = await createOpeningKey("cloud-tokens");
    const { sealed } = connectorProofsResponse.parse(bodyOf(await t.ask({ public_key: key.publicKey })));
    await expect(key.open(sealed!)).rejects.toThrow();
  });

  it("全体のトグルが Off なら 404 で、コネクタの表が無くても断り、何も書かない", async () => {
    for (const on of [[], ["connectors.notion"]]) {
      const t = await setup({ on, hasTable: false });
      const response = await t.ask();
      expect([response.statusCode, bodyOf(response)["reason"]]).toEqual([404, "feature_disabled"]);
      expect([t.proofs(), t.audits()]).toEqual([[], []]);
    }
  });

  it("コネクタの表が無い設置でトグルを On にしても、証明の発行だけが 503 になり、ほかの操作は動く", async () => {
    const t = await setup({ hasTable: false });
    expect((await t.ask()).statusCode).toBe(503);
    expect((await t.post(HEARTBEAT_PATH, heartbeatBody())).statusCode).toBe(200);
  });

  it("始める・再開する途中のセッションにも発行し、動き出した後も同じ証明が通る", async () => {
    const t = await setup();
    const resumed_at = new Date(NOW).toISOString();
    t.session({ state: "resuming", instruction: "start", resumed_at });
    const { proof } = await t.issue();
    expect(await t.caller(proof)).not.toBeNull();
    t.session({ state: "running", resumed_at });
    expect(await t.caller(proof)).not.toBeNull();
  });

  it.each<[string, Partial<SessionContainerRow>]>([
    ["止めている途中", { state: "stopping", instruction: "stop" }],
    ["止めたセッション", { state: "stopped" }],
    ["別の PC へ移したセッション", { state: "moved", moved_to: MCH2 }],
    ["前の世代の要求", { generation: 2 }],
  ])("%sには発行せず、理由を返さない", async (_what, over) => {
    const t = await setup();
    t.session(over);
    expect(await t.sealedOf()).toBeNull();
    expect(t.proofs()).toEqual([]);
    expect(t.audits()).toMatchObject([{ result: { reasons: ["connector_proof_unavailable"] } }]);
    expect(t.lines.join("\n")).toContain("not_live");
  });

  it("ほかの人のマシンのセッションと、席を失った人には発行しない", async () => {
    const other = await setup();
    other.e.table.remove("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` });
    other.session({ machine_id: MEMBER_MCH });
    expect(await other.sealedOf()).toBeNull();
    const left = await setup();
    left.leaveSeat();
    expect(await left.sealedOf()).toBeNull();
    expect([other.proofs(), left.proofs()]).toEqual([[], []]);
  });
});

describe("呼び出しごとの確かめ", () => {
  type World = Awaited<ReturnType<typeof setup>>;

  it("証明・セッション・席・割り当て・接続がそろえば、本人の接続と使える範囲を返す", async () => {
    const t = await setup();
    const { proof } = await t.issue();
    expect(await t.call(proof)).toMatchObject({ ok: true, connection: { connection_id: CNN, holder_id: OWNER }, access: "write" });
    t.connection({ access: "read" });
    expect(await t.call(proof)).toMatchObject({ ok: true, access: "read" });
  });

  it.each<[string, (t: World) => void]>([
    ["セッションの停止の途中", (t) => t.session({ state: "stopping", instruction: "stop" })],
    ["セッションの停止", (t) => t.session({ state: "stopped" })],
    ["止めた後の再開（世代が違う）", (t) => t.session({ resumed_at: new Date(NOW + 1_000).toISOString() })],
    ["セッションの削除", (t) => t.e.table.remove("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` })],
    ["席の削除", (t) => t.leaveSeat()],
    ["プロジェクトの割り当ての変更", (t) => t.project({ current_team_id: OTHER_TEAM })],
    ["マシンの停止", (t) => t.machine({ state: "suspended" })],
    ["期限切れ", (t) => (t.e.clock.ms += HOUR)],
  ])("%sの後は、次の 1 回から証明を断る", async (_what, change) => {
    const t = await setup();
    const { proof } = await t.issue();
    expect(await t.call(proof)).toMatchObject({ ok: true });
    change(t);
    expect(await t.call(proof)).toBe("proof_refused");
  });

  it.each<[string, (t: World) => void, string]>([
    ["切断", (t) => t.e.table.remove("connectors", connectorConnectionKey({ holder_id: OWNER, connection_id: CNN })), "not_connected"],
    ["チームの「止める」", (t) => t.limit("stopped"), "stopped_by_team"],
    ["再認証が要る", (t) => t.connection({ state: "reauth_required" }), "reauth_required"],
    ["チームのアプリの登録の削除", (t) => t.connection({ app: { kind: "team", team_id: TEAM, app_id: CAP } }), "not_connected"],
  ])("%sの後は、次の 1 回からそのコネクタを断る", async (_what, change, refusal) => {
    const t = await setup();
    const { proof } = await t.issue();
    expect(await t.call(proof)).toMatchObject({ ok: true });
    change(t);
    expect(await t.call(proof)).toEqual({ ok: false, refusal });
  });

  it("チームの登録で結んだ接続は、同じ登録がある間だけ使える", async () => {
    const t = await setup();
    const { proof } = await t.issue();
    const app = (app_id: string) => t.e.table.seed("connectors", writeRow(connectorAppCodec, { ...base, app_id, holder_id: TEAM, connector: "notion", client_id: "client-1", updated_by: OWNER, updated_at: AT }));
    t.connection({ app: { kind: "team", team_id: TEAM, app_id: CAP } });
    app(CAP);
    expect(await t.call(proof)).toMatchObject({ ok: true });
    app(`cap_${uuid(0x63)}`);
    expect(await t.call(proof)).toEqual({ ok: false, refusal: "not_connected" });
  });

  it("チームが読むだけにすれば、書くを選んだ本人も読むだけになる。ほかのチームの上限は効かない", async () => {
    const t = await setup();
    const { proof } = await t.issue();
    t.limit("stopped", OTHER_TEAM);
    expect(await t.call(proof)).toMatchObject({ ok: true, access: "write" });
    t.limit("read_only");
    expect(await t.call(proof)).toMatchObject({ ok: true, access: "read" });
  });

  it("ほかの人の接続は使えず、つないでいないのと同じ答えになる", async () => {
    const t = await setup();
    const { proof } = await t.issue();
    t.e.table.remove("connectors", connectorConnectionKey({ holder_id: OWNER, connection_id: CNN }));
    t.connection({ holder_id: MEMBER });
    expect(await t.call(proof)).toEqual({ ok: false, refusal: "not_connected" });
  });

  it("種類のトグルが Off か、宣言に無い種類は断る", async () => {
    const t = await setup({ on: ["connectors"] });
    const { proof } = await t.issue();
    expect(await t.call(proof)).toEqual({ ok: false, refusal: "disabled" });
    const all = await setup();
    expect(await all.call((await all.issue()).proof, "unknown")).toEqual({ ok: false, refusal: "disabled" });
  });

  it("発行した後に全体のトグルを Off にすれば、残った証明を通さない", async () => {
    const t = await setup();
    const { proof } = await t.issue();
    const off = { isOn: async () => false };
    expect(await readConnectorCaller(t.e.userDb, off, proof, NOW)).toBeNull();
  });

  it("知らない証明は通さず、入れ替えた後も前の証明は自分の期限まで通る", async () => {
    const t = await setup();
    const first = await t.issue();
    const second = await t.issue();
    expect(second.proof).not.toBe(first.proof);
    expect([await t.caller("x".repeat(43)), await t.caller(first.proof), await t.caller(second.proof)]).toEqual([null, expect.anything(), expect.anything()]);
  });
});
