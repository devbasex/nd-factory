import type { NdfChangeResult } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec, type MachineRow, type NdfSettingDefinition, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { hasNdfSettingChanges, ndfSettingResultsCreate, ndfSettingsForMachine } from "../../src/modules/local/ndf-setting-changes.ts";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { bodyOf, fakeConnections, newEnv, register, send } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MCH2, MEMBER, OTHER_PRJ, OWNER, refusal, SES, uuid, world } from "./world.ts";

// ndf設定の変更（#752。detail/ndf-settings.md の「正本と受け渡し」「変更の行き違い」「守り」）。キーの名前は作り物

const DAY_MS = 86_400_000;
const definition = (over: Partial<NdfSettingDefinition> = {}): NdfSettingDefinition => ({ key: "sample.limit", description: "", description_en: null, unit: null, class: "normal", scopes: ["user", "pc"], pending: false, settable: true, rule: { type: "integer", minimum: 1 }, ...over });
const DEFINITIONS = [definition(), definition({ key: "sample.mode", rule: { type: "string", enum: ["low", "high"] } }), definition({ key: "sample.hook", class: "command", rule: { type: "string" } })];

const setup = async () => {
  const connections = fakeConnections();
  const w = world({ connections });
  for (const [machineId, name] of [[MCH, "note"], [MCH2, "desk"]] as const) w.machine(machineId, OWNER, { containers: "ready", name });
  for (const machine_id of [MCH, MCH2]) w.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id, connection_id: `conn-${machine_id}`, connected_at: new Date(w.now.ms).toISOString(), expire_at: Math.floor(w.now.ms / 1000) + 3600 }));
  const define = (machine_id: typeof MCH, definitions: NdfSettingDefinition[]) =>
    ndfSettingReportsCreate(w.db, { machine_id, places: [] }, { reading: { place: "pc", ndf_version: "12.3.20", definitions_digest: (machine_id === MCH ? "a" : "b").repeat(64), problem: null, values: [], unknown: [], read_at: new Date(w.now.ms).toISOString() }, definitions }, w.now.ms);
  await define(MCH, DEFINITIONS);
  const change = (item: object, principal: Principal = human(OWNER)) => w.call(principal, "ndf_setting_changes.create", { machine_id: MCH, scope: "pc", key: "sample.limit", value: "3", expected: null, ...item });
  const get = async () => (await w.read(human(OWNER), "ndf_setting_changes.get", { machine_id: MCH })).item as { user_values: unknown[]; user_problems: unknown[]; changes: Record<string, unknown>[] };
  const on = (machine_id: typeof MCH) => ({ machine_id, user_id: OWNER });
  const hand = (machine_id = MCH) => ndfSettingsForMachine(w.db, on(machine_id), w.now.ms);
  const due = (machine_id = MCH) => hasNdfSettingChanges(w.db, on(machine_id), w.now.ms);
  const report = (results: NdfChangeResult[], user?: { version: number; problem: string | null }, machine_id = MCH) => ndfSettingResultsCreate(w.db, on(machine_id), { results, ...(user === undefined ? {} : { user }) }, w.now.ms);
  const applied = (change_id: unknown): NdfChangeResult => ({ change_id: String(change_id), state: "applied", current: null, text: "" });
  return { w, connections, define, change, get, hand, due, report, applied };
};

describe("所有PC の変更", () => {
  it("残して PC に知らせ、PC が受け取って結果を返すと反映済みになる。つながるまでは反映前のまま", async () => {
    const s = await setup();
    const { item } = await s.change({});
    expect(item["state"]).toBe("pending");
    expect(s.connections.posted.map((p) => [p.connectionId, JSON.parse(p.data)])).toEqual([[`conn-${MCH}`, { type: "settings" }]]);
    s.w.now.ms += 3 * DAY_MS;
    expect((await s.get()).changes).toMatchObject([{ change_id: item["change_id"], scope: "pc", key: "sample.limit", value: "3", state: "pending", delivered: null }]);
    expect([await s.due(), await s.due(MCH2)]).toEqual([true, false]);
    expect(await s.hand()).toEqual({ user: null, changes: [{ change_id: item["change_id"], key: "sample.limit", value: "3", expected: null }] });
    // 結果が届くまでは、起き直した PC へもう一度渡す
    expect((await s.hand()).changes).toHaveLength(1);
    expect(await s.report([s.applied(item["change_id"])])).toEqual(["recorded"]);
    expect(await s.report([s.applied(item["change_id"])])).toEqual(["closed"]);
    expect((await s.get()).changes).toMatchObject([{ state: "applied" }]);
    expect(await s.due()).toBe(false);
  });

  it("渡す前に重ねた変更は後のものに置き換える。渡した後なら、結果が出てから、渡した値の上に次を渡す", async () => {
    const s = await setup();
    await s.change({ value: "3" });
    const second = await s.change({ value: "4" });
    const other = await s.change({ key: "sample.mode", value: '"low"' });
    expect((await s.get()).changes.map((c) => [c["value"], c["state"]])).toEqual([['"low"', "pending"], ["4", "pending"], ["3", "withdrawn"]]);
    await s.hand();
    const third = await s.change({ value: "5" });
    expect((await s.hand()).changes.map((c) => c.change_id)).toEqual([second.item["change_id"], other.item["change_id"]]);
    await s.report([s.applied(second.item["change_id"]), s.applied(other.item["change_id"])]);
    expect((await s.hand()).changes).toEqual([{ change_id: third.item["change_id"], key: "sample.limit", value: "5", expected: "4" }]);
  });

  it("待つ間に PC の値が変わっていたら、PC の今の値と一緒に知らせる", async () => {
    const s = await setup();
    const { item } = await s.change({ expected: "2" });
    await s.hand();
    await s.report([{ change_id: String(item["change_id"]), state: "conflict", current: "7", text: "" }]);
    expect((await s.get()).changes).toMatchObject([{ state: "conflict", value: "3", current: "7" }]);
  });

  it("渡す前だけ取り下げられる。取り下げた変更は渡さない", async () => {
    const s = await setup();
    const first = await s.change({});
    const withdraw = (change_id: unknown, principal = human(OWNER)) => s.w.call(principal, "ndf_setting_changes.withdraw", { machine_id: MCH, change_id }, false);
    expect(await withdraw(first.item["change_id"], human(MEMBER))).toMatchObject(refusal(404, "not_found"));
    expect(await withdraw(first.item["change_id"])).toMatchObject({ ok: true, item: { state: "withdrawn" } });
    expect((await s.hand()).changes).toEqual([]);
    const second = await s.change({});
    await s.hand();
    expect(await withdraw(second.item["change_id"])).toMatchObject(refusal(409, "ndf_setting_change_started"));
  });

  it("30 日つながらなければ期限切れにして、渡さない", async () => {
    const s = await setup();
    await s.change({});
    s.w.now.ms += 31 * DAY_MS;
    expect([await s.due(), (await s.hand()).changes]).toEqual([false, []]);
    expect((await s.get()).changes).toMatchObject([{ state: "expired" }]);
  });
});

describe("ユーザーの変更", () => {
  it("すぐ保存し、オフラインの PC も後から受け取る。反映した PC の数を返す", async () => {
    const s = await setup();
    expect((await s.change({ scope: "user" })).item["state"]).toBe("applied");
    expect(s.connections.posted).toHaveLength(2);
    expect(await s.get()).toMatchObject({ user_values: [{ key: "sample.limit", value: "3" }], changes: [{ scope: "user", state: "applied", delivered: { done: 0, total: 2, here_at: null } }] });
    const user = { version: 1, values: [{ key: "sample.limit", value: "3" }] };
    expect(await s.hand()).toEqual({ user, changes: [] });
    await s.report([], { version: 1, problem: null });
    expect([await s.due(), await s.due(MCH2)]).toEqual([false, true]);
    expect((await s.get()).changes).toMatchObject([{ delivered: { done: 1, total: 2, here_at: new Date(s.w.now.ms).toISOString() } }]);
    s.w.now.ms += 40 * DAY_MS;
    expect(await s.hand(MCH2)).toEqual({ user, changes: [] });
    await s.report([], { version: 1, problem: "sample.limit の値が合わない" }, MCH2);
    expect(await s.get()).toMatchObject({ user_problems: [{ machine_id: MCH2, name: "desk", text: "sample.limit の値が合わない" }] });
    // 断った版を、何度も渡さない
    expect(await s.due(MCH2)).toBe(false);
  });

  // #967
  it("PC が同じ版を知らせ直しても、反映した時刻は最初に知らせた時刻のまま。新しい版を受けたら、その時刻に進む", async () => {
    const s = await setup();
    await s.change({ scope: "user" });
    await s.report([], { version: 1, problem: null });
    const first = new Date(s.w.now.ms).toISOString();
    s.w.now.ms += 4 * 3_600_000;
    await s.report([], { version: 1, problem: null });
    expect((await s.get()).changes).toMatchObject([{ delivered: { done: 1, here_at: first } }]);
    await s.change({ scope: "user", value: "4", expected: "3" });
    s.w.now.ms += 60_000;
    await s.report([], { version: 2, problem: null });
    expect((await s.get()).changes[0]).toMatchObject({ value: "4", delivered: { done: 1, here_at: new Date(s.w.now.ms).toISOString() } });
  });

  it("編集と削除ができる。画面で見ていた値と違えば変えない", async () => {
    const s = await setup();
    await s.change({ scope: "user" });
    expect(await s.change({ scope: "user", value: "9" })).toMatchObject(refusal(409, "ndf_setting_changed"));
    expect(await s.change({ scope: "user", value: "4", expected: "3" })).toMatchObject({ ok: true });
    expect(await s.change({ scope: "user", key: "sample.mode", value: '"high"' })).toMatchObject({ ok: true });
    expect(await s.change({ scope: "user", value: null, expected: "4" })).toMatchObject({ ok: true });
    expect(await s.change({ scope: "user", value: null })).toMatchObject(refusal(409, "ndf_setting_changed"));
    expect((await s.hand()).user).toEqual({ version: 4, values: [{ key: "sample.mode", value: '"high"' }] });
  });

  it("どの PC の定義にも合う値だけを受ける。キーを知らない PC は妨げない", async () => {
    const s = await setup();
    await s.define(MCH2, [definition({ rule: { type: "integer", maximum: 5 } })]);
    expect(await s.change({ scope: "user", value: "6" })).toMatchObject(refusal(409, "ndf_setting_invalid"));
    expect(await s.change({ scope: "user", value: "5" })).toMatchObject({ ok: true });
    expect(await s.change({ scope: "user", key: "sample.mode", value: '"low"' })).toMatchObject({ ok: true });
  });
});

describe("守り", () => {
  it.each([
    [{ key: "sample.none" }, "ndf_setting_not_allowed"],
    [{ key: "sample.hook", value: '"rm"' }, "ndf_setting_not_allowed"],
    [{ value: "0" }, "ndf_setting_invalid"],
    [{ value: "{" }, "ndf_setting_invalid"],
  ])("%j は、ユーザーでも所有PC でも断り、何も残さない", async (item, reason) => {
    const s = await setup();
    for (const scope of ["user", "pc"]) expect(await s.change({ scope, ...item })).toMatchObject(refusal(409, reason));
    expect(await s.get()).toMatchObject({ user_values: [], changes: [] });
  });

  it("PC から定義が届いていなければ断る", async () => {
    const s = await setup();
    expect(await s.change({ machine_id: MCH2 })).toMatchObject(refusal(409, "ndf_setting_not_read"));
  });

  it("ほかの人のマシンは 404、委任は human_only で断る", async () => {
    const s = await setup();
    expect(await s.change({}, human(MEMBER))).toMatchObject(refusal(404, "not_found"));
    expect(await s.change({}, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await s.w.read(human(MEMBER), "ndf_setting_changes.get", { machine_id: MCH })).toMatchObject(refusal(404, "not_found"));
  });

  it("操作の記録に、だれが・どのスコープの・どのキーを・追加か変更か削除したかが残る。値は残らない", async () => {
    const s = await setup();
    await s.change({ scope: "user", value: "31415" });
    await s.change({ value: "27182", expected: "2" });
    await s.change({ scope: "user", value: null, expected: "31415" });
    await s.change({ value: "0" });
    const rows = s.w.table.rows("audit").filter((row) => row["operation"] === "ndf_setting_changes.create" && row["item_index"] !== undefined);
    expect(rows.map((row) => [row["pk"], row["setting"]])).toEqual([
      [`USER#${OWNER}`, { scope: "user", key: "sample.limit", action: "add" }],
      [`USER#${OWNER}`, { scope: "pc", key: "sample.limit", action: "change" }],
      [`USER#${OWNER}`, { scope: "user", key: "sample.limit", action: "remove" }],
      [`USER#${OWNER}`, undefined],
    ]);
    expect(JSON.stringify(s.w.table.rows("audit"))).not.toMatch(/31415|27182/);
  });
});

describe("コンテナの変更", () => {
  const OTHER = `ses_${uuid(0x52)}` as const;
  const withContainers = async (over: Partial<MachineRow> = {}) => {
    const s = await setup();
    const machine = { runtime_version: "2026.1216.2230", runtime_features: ["container_settings"], places: [{ container_id: "dev-0", container_name: null, state: "running" as const, last_seen_at: new Date(s.w.now.ms).toISOString() }], ...over };
    s.w.machine(MCH, OWNER, { containers: "ready", ...machine });
    const state = (session_id: SessionContainerRow["session_id"], value: SessionContainerRow["state"]) => s.w.session({ session_id, machine_id: MCH, state: value });
    state(SES, "running");
    state(OTHER, "running");
    for (const place of [SES, OTHER, "dev-0"]) {
      await ndfSettingReportsCreate(s.w.db, { machine_id: MCH, places: machine.places }, { reading: { place, ndf_version: "12.4.1", definitions_digest: "c".repeat(64), problem: null, values: [], unknown: [], read_at: new Date(s.w.now.ms).toISOString() }, definitions: [definition({ scopes: ["container"] }), definition({ key: "sample.hook", scopes: ["container"], class: "command", rule: { type: "string" } })] }, s.w.now.ms);
    }
    const on = { machine_id: MCH, user_id: OWNER, ...machine };
    return { ...s, state, changeIn: (place: string | undefined, item: object = {}) => s.change({ scope: "container", ...(place === undefined ? {} : { place }), ...item }), hand: async () => (await ndfSettingsForMachine(s.w.db, on, s.w.now.ms)).changes, due: () => hasNdfSettingChanges(s.w.db, on, s.w.now.ms) };
  };

  it("変えるコンテナを付けて渡し、結果を受けると反映済みになる。同じキーでも、ほかのコンテナと所有PC の変更とは混ざらない", async () => {
    const s = await withContainers();
    const first = await s.changeIn(SES);
    const other = await s.changeIn(OTHER, { value: "4" });
    const dev = await s.changeIn("dev-0", { value: "5" });
    const pc = await s.change({ value: "6" });
    const again = await s.changeIn(SES, { value: "7" });
    expect(await s.hand()).toEqual([
      { change_id: other.item["change_id"], place: OTHER, key: "sample.limit", value: "4", expected: null },
      { change_id: dev.item["change_id"], place: "dev-0", key: "sample.limit", value: "5", expected: null },
      { change_id: pc.item["change_id"], key: "sample.limit", value: "6", expected: null },
      { change_id: again.item["change_id"], place: SES, key: "sample.limit", value: "7", expected: null },
    ]);
    expect(await s.report([s.applied(again.item["change_id"])])).toEqual(["recorded"]);
    const { changes, ...got } = await s.get();
    expect(got).toMatchObject({ container_writable: true });
    expect(changes.map((c) => [c["change_id"], c["scope"], c["place"], c["state"]])).toEqual([
      [again.item["change_id"], "container", SES, "applied"],
      [pc.item["change_id"], "pc", null, "handed"],
      [dev.item["change_id"], "container", "dev-0", "handed"],
      [other.item["change_id"], "container", OTHER, "handed"],
      [first.item["change_id"], "container", SES, "withdrawn"],
    ]);
    // place を知らない前の API は、NDF_CHANGE# の行だけを所有PC の変更として読む
    expect(s.w.table.rows("local").filter((row) => String(row["sk"]).startsWith("NDF_CHANGE#")).map((row) => row["change_id"])).toEqual([pc.item["change_id"]]);
  });

  it("止まっているコンテナの変更は、動き出すまで渡さず、取り下げられる", async () => {
    const s = await withContainers();
    s.state(SES, "stopped");
    const { item } = await s.changeIn(SES);
    expect([await s.due(), await s.hand()]).toEqual([false, []]);
    expect((await s.get()).changes).toMatchObject([{ state: "pending" }]);
    s.state(SES, "running");
    expect([await s.due(), (await s.hand()).length]).toEqual([true, 1]);
    s.state(OTHER, "stopped");
    const second = await s.changeIn(OTHER);
    expect(await s.w.call(human(OWNER), "ndf_setting_changes.withdraw", { machine_id: MCH, change_id: second.item["change_id"] }, false)).toMatchObject({ ok: true });
    expect(item["state"]).toBe("pending");
  });

  it("コンテナが無くなったら、待っている変更を取り消す。別のコンテナへは渡さない", async () => {
    const s = await withContainers();
    await s.changeIn(SES);
    await s.hand();
    s.w.table.remove("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` });
    expect([await s.due(), await s.hand(), await s.due()]).toEqual([true, [], false]);
    expect((await s.get()).changes).toMatchObject([{ state: "withdrawn" }]);
  });

  it("無いコンテナ・許していないキー・形の違う値・古い nd ランタイムは断り、何も残さない", async () => {
    const s = await withContainers();
    for (const place of [undefined, "pc", "dev-9", `ses_${uuid(0x99)}`]) expect(await s.changeIn(place)).toMatchObject(refusal(404, "not_found"));
    expect(await s.changeIn(SES, { key: "sample.hook", value: '"rm"' })).toMatchObject(refusal(409, "ndf_setting_not_allowed"));
    expect(await s.changeIn(SES, { value: "0" })).toMatchObject(refusal(409, "ndf_setting_invalid"));
    // 0.x は番号によらず受け取れない
    const old = await withContainers({ runtime_version: "0.15.0", runtime_features: undefined });
    expect(await old.changeIn(SES)).toMatchObject(refusal(409, "runtime_outdated"));
    expect([(await s.get()).changes, await old.get()]).toMatchObject([[], { container_writable: false, changes: [] }]);
  });

  it("操作の記録に、スコープ・キー・どのセッションかが残る。値は残らない", async () => {
    const s = await withContainers();
    const { item } = await s.changeIn(SES, { value: "31415" });
    const row = s.w.table.rows("audit").find((r) => r["operation"] === "ndf_setting_changes.create" && r["item_index"] !== undefined);
    expect(row).toMatchObject({ pk: `USER#${OWNER}`, setting: { scope: "container", key: "sample.limit", action: "add" }, target_ids: [MCH, SES, item["change_id"]] });
    expect(JSON.stringify(s.w.table.rows("audit"))).not.toContain("31415");
  });

  it("委任には、見せないセッションの変更を返さない", async () => {
    const s = await withContainers();
    s.w.session({ session_id: OTHER, machine_id: MCH, project_id: OTHER_PRJ, state: "running", consultation: { theme_id: `thm_${uuid(1)}`, web: false } });
    await s.changeIn(SES);
    await s.changeIn(OTHER);
    const principal = delegation(OWNER);
    if (principal.kind !== "delegation") throw new Error("委任でない");
    const seen = (await s.w.read({ ...principal, scope: { ...principal.scope, localMachines: true } }, "ndf_setting_changes.get", { machine_id: MCH })).item as { changes: Record<string, unknown>[] };
    expect(seen.changes.map((c) => c["place"])).toEqual([SES]);
  });
});

it("エンドポイント machine が、変更を渡し、結果を受ける。形の違う結果は 400", async () => {
  const e = await newEnv();
  const heartbeat = await register(e);
  const listed = await send(e, { path: "/v1/machine/ndf_settings/list", body: {}, token: heartbeat.token, nonce: heartbeat.nonce });
  expect([listed.statusCode, bodyOf(listed)]).toEqual([200, expect.objectContaining({ user: null, changes: [] })]);
  const nonce = String(listed.headers["DPoP-Nonce"]);
  const bad = await send(e, { path: "/v1/machine/ndf_setting_results/create", body: { results: [] }, token: heartbeat.token, nonce });
  expect(bad.statusCode).toBe(400);
  const ok = await send(e, { path: "/v1/machine/ndf_setting_results/create", body: { results: [], user: { version: 1, problem: null } }, token: heartbeat.token, nonce });
  expect([ok.statusCode, bodyOf(ok)["results"]]).toEqual([200, []]);
});
