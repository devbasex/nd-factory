import { createHash } from "node:crypto";
import { connectorProofPlain, connectorProofsResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorAppCodec, connectorConnectionKey } from "@nd-factory/contracts/rows/connectors";
import { type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { readConnectorCaller } from "../../src/modules/local/connector-proofs.ts";
import { AT, base, CAP, CNN, GROUP_A, HOUR, RELAY_FUNCTION_URL, setup } from "./connector-harness.ts";
import { bodyOf, NOW } from "./machine-harness.ts";
import { MCH, MCH2, MEMBER, MEMBER_MCH, OTHER_TEAM, OWNER, PRJ, SES, TEAM, uuid } from "./world.ts";

// コネクタの証明の発行と、呼び出しごとの確かめ（docs/nd-factory/connectors.md の「コネクタの証明」）。
// マシンの経路と確かめの部品を、同じ偽の表の上で動かす

describe("コネクタの証明の発行", () => {
  it("動いているセッションに、1 時間の証明を中継の宛先と一緒に包んで返し、ハッシュの行だけを置く", async () => {
    const t = await setup();
    const { proof, expires_at, relay_url } = await t.issue();
    expect(Date.parse(expires_at)).toBe(NOW + HOUR);
    expect(relay_url).toBe(RELAY_FUNCTION_URL);
    expect(t.proofs()).toMatchObject([{ proof_sha256: createHash("sha256").update(proof).digest("hex"), user_id: OWNER, session_id: SES, machine_id: MCH, session_started_at: AT, expires_at }]);
    expect(t.audits()).toMatchObject([{ target_ids: expect.arrayContaining([SES]), result: { outcome: "ok", reasons: [] } }]);
    expect(await t.caller(proof)).toEqual({ userId: OWNER, sessionId: SES, projectId: PRJ, team: { kind: "team", teamId: TEAM }, isMission: false });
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

  it("中継の宛先が無ければ、証明を作らずに null を返し、理由をログにだけ出す", async () => {
    const t = await setup({ relayUrl: null });
    expect(await t.sealedOf()).toBeNull();
    expect(t.proofs()).toEqual([]);
    expect(t.audits()).toMatchObject([{ result: { reasons: ["connector_proof_unavailable"] } }]);
    expect(t.lines.join()).toContain("relay_url_missing");
  });

  it("別の用途の鍵では、包んだ証明を開けない", async () => {
    const t = await setup();
    const key = await createOpeningKey("cloud-tokens");
    const { sealed } = connectorProofsResponse.parse(bodyOf(await t.ask({ public_key: key.publicKey })));
    await expect(key.open(sealed!)).rejects.toThrow();
  });

  it("全体のトグルが Off なら、コネクタの表に触れずに 404 で断り、断ったことだけを記録に残す", async () => {
    for (const on of [[], ["connectors.notion"]]) {
      const t = await setup({ on, canTouchTable: false });
      const response = await t.ask();
      expect([response.statusCode, bodyOf(response)["reason"]]).toEqual([404, "feature_disabled"]);
      expect(t.proofs()).toEqual([]);
      expect(t.audits()).toMatchObject([{ result: { outcome: "rejected", status: 404, reasons: ["feature_disabled"] } }]);
    }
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
    ["プロジェクトの削除", (t) => t.e.table.remove("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" })],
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
    ["プロジェクトの割り当ての変更", (t) => t.project({ current_team_id: OTHER_TEAM }), "team_changed"],
    ["再認証が要る", (t) => t.connection({ state: "reauth_required" }), "reauth_required"],
    ["本人が無効にすること", (t) => t.connection({ enabled: false }), "turned_off"],
    ["チームのアプリの登録の削除", (t) => t.connection({ app: { kind: "team", team_id: TEAM, app_id: CAP } }), "not_connected"],
  ])("%sの後は、次の 1 回からそのコネクタを断る", async (_what, change, refusal) => {
    const t = await setup();
    const { proof } = await t.issue();
    expect(await t.call(proof)).toMatchObject({ ok: true });
    change(t);
    expect(await t.call(proof)).toMatchObject({ ok: false, refusal });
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

describe("接続のチームの照合（docs/nd-factory/connector-connections.md の「接続とチーム」）", () => {
  const NOT_CONNECTED = { ok: false, refusal: "not_connected" };
  const MISSION = { theme_id: `thm_${uuid(1)}`, mission: true } as never;

  it.each([
    ["別のチームの", { team_id: OTHER_TEAM }],
    ["チームの決まっていない", { team_id: undefined }],
    ["「どのグループでも使う」だった", { team_id: undefined, account_group: "any" }],
  ] as const)("%s接続は、つないでいないのと同じ答えになる", async (_name, over) => {
    const t = await setup();
    const { proof } = await t.issue();
    t.connection(over);
    expect(await t.call(proof)).toEqual(NOT_CONNECTED);
  });

  it("同じチームに同じ種類の接続が 2 つ残っていれば、どちらも使わない", async () => {
    const t = await setup();
    const { proof } = await t.issue();
    t.connection({ connection_id: `cnn_${uuid(0x63)}` });
    expect(await t.call(proof)).toEqual(NOT_CONNECTED);
  });

  it("セッションのアカウントグループは照合に使わない", async () => {
    const t = await setup();
    t.groups(GROUP_A);
    t.session({ account_group: GROUP_A });
    expect(await t.call((await t.issue()).proof)).toMatchObject({ ok: true, connection: { connection_id: CNN } });
  });

  it.each([
    ["選んでいなければ no_team", {}, { ok: false, refusal: "no_team" }],
    ["接続のあるチームを選べば、その接続", { connector_team_id: TEAM }, { ok: true, connection: { connection_id: CNN } }],
    ["席の無いチームを選んでいれば team_changed", { connector_team_id: OTHER_TEAM }, { ok: false, refusal: "team_changed" }],
  ] as const)("ミッションのセッションは、%s", async (_name, chosen, expected) => {
    const t = await setup();
    t.session({ consultation: MISSION, ...chosen });
    expect(await t.call((await t.issue()).proof)).toMatchObject(expected);
  });
});
