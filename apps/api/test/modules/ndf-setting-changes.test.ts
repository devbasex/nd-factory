import type { NdfChangeResult } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec, ndfChangeCodec, type NdfChangeRow, type NdfSettingDefinition } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { hasNdfSettingChanges, ndfSettingResultsCreate, ndfSettingsForMachine } from "../../src/modules/local/ndf-setting-changes.ts";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { bodyOf, fakeConnections, newEnv, register, send } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MCH2, MEMBER, OWNER, refusal, SES, uuid, world } from "./world.ts";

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

  it("編集と削除ができる。フロントで見ていた値と違えば変えない", async () => {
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

describe("書けるかを知らせない前の nd ランタイム", () => {
  const { settable: _, ...old } = definition();

  it("ほかの PC が値を確かめられれば、ユーザーの変更は断らずに保存する", async () => {
    const s = await setup();
    await s.define(MCH2, [old]);
    expect(await s.change({ scope: "user" })).toMatchObject({ ok: true, item: { state: "applied" } });
    expect(await s.change({ scope: "user", value: "0", expected: "3" })).toMatchObject(refusal(409, "ndf_setting_invalid"));
  });

  it("確かめられる PC が無いか、その PC の値なら、書かずに更新が要ることを返す", async () => {
    const s = await setup();
    await s.define(MCH, [old]);
    for (const scope of ["user", "pc"]) expect(await s.change({ scope })).toMatchObject(refusal(409, "runtime_outdated"));
    expect(await s.get()).toMatchObject({ user_values: [], changes: [] });
  });

  it("更新しても変えられないキーには、更新を勧めない", async () => {
    const s = await setup();
    await s.define(MCH, [{ ...old, class: "command" }]);
    for (const scope of ["user", "pc"]) expect(await s.change({ scope })).toMatchObject(refusal(409, "ndf_setting_not_allowed"));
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
    // 作った ID（UUID）は乱数の 16 進を含み、値の数字が偶然入りうるので、伏せてから値が無いことを見る
    const withoutIds = JSON.stringify(s.w.table.rows("audit")).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>");
    expect(withoutIds).not.toMatch(/31415|27182/);
  });
});

describe("廃止したコンテナのスコープ（#1196）", () => {
  /** 前の版が残したコンテナの変更の行（NDF_CHANGE_IN#） */
  const seedRetired = (s: Awaited<ReturnType<typeof setup>>, n: number, state: NdfChangeRow["state"]): string => {
    const at = new Date(s.w.now.ms).toISOString();
    const change_id = `nsc_${uuid(0x70 + n)}`;
    s.w.table.seed("local", writeRow(ndfChangeCodec, { schema_version: 1, version: 1, incarnation: INC, change_id, user_id: OWNER, machine_id: MCH, place: SES, key: "sample.limit", value: "8", expected: null, state, current: null, text: "", settings_version: null, created_at: at, updated_at: at, expire_at: Math.floor(s.w.now.ms / 1000) + 30 * 86_400 }));
    return change_id;
  };

  it("コンテナのスコープの変更は、形で断り、何も残さない", async () => {
    const s = await setup();
    expect(await s.change({ scope: "container", place: SES })).toMatchObject({ ok: false, status: 400 });
    expect(await s.change({ scope: "container" })).toMatchObject({ ok: false, status: 400 });
    expect(await s.get()).toMatchObject({ changes: [] });
    expect(s.w.table.rows("local").filter((row) => String(row["sk"]).startsWith("NDF_CHANGE"))).toEqual([]);
  });

  it("前の版が残した渡す前の変更は、PC へ渡さずに取り消し、フロントにも返さない。所有PC の同じキーの変更は妨げない", async () => {
    const s = await setup();
    const retired = seedRetired(s, 1, "pending");
    const handed = seedRetired(s, 2, "handed");
    expect(await s.due()).toBe(true);
    const pc = await s.change({ value: "6" });
    expect(await s.hand()).toEqual({ user: null, changes: [{ change_id: pc.item["change_id"], key: "sample.limit", value: "6", expected: null }] });
    expect(s.w.table.rows("local").filter((row) => [retired, handed].includes(String(row["change_id"]))).map((row) => [row["change_id"], row["state"]])).toEqual([
      [retired, "withdrawn"],
      [handed, "handed"],
    ]);
    const got = await s.get();
    expect(got.changes.map((c) => c["change_id"])).toEqual([pc.item["change_id"]]);
    expect(got).not.toHaveProperty("container_writable");
    // 前の nd ランタイムが渡した後の結果は、受けて閉じる
    expect(await s.report([s.applied(handed)])).toEqual(["recorded"]);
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
