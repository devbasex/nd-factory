import type { NdfPullResult } from "@nd-factory/contracts/machine-endpoint";
import { type MachineRow, type NdfSettingDefinition, type SessionQueue, sessionQueueCodec } from "@nd-factory/contracts/rows/local";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { hasNdfSettingChanges, ndfSettingResultsCreate, ndfSettingsForMachine } from "../../src/modules/local/ndf-setting-changes.ts";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { delegation, human, INC, MCH, MEMBER, MEMBER_MCH, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// サブリポジトリの巡回（#2840。docs/nd-factory/detail/ndf-settings.md の「サブリポジトリの巡回」）。リポジトリは acme/Web がメイン、acme/api と acme/docs がサブ

const KEY = "queue.sub_patrols";
const FEATURES = { containers: "ready", runtime_version: "2026.1216.2230", runtime_features: ["repository_settings", "sub_patrols"], enabled_team_ids: [TEAM] } as const;
const definition = (key: string): NdfSettingDefinition => ({ key, description: "", description_en: null, unit: null, class: "normal", scopes: ["repo"], pending: false, settable: true });
const MEMBER_SES = `ses_${uuid(0x52)}` as const;
const TIMES = [{ kind: "discover", triggers: [{ trigger: "interval_seconds", every: 86_400, at: "2026-12-11T00:00:00.000Z", left: null }] }];
type Sub = { repository: string; value: unknown; change: Record<string, unknown> | null; times: unknown };
type Patrols = { unavailable: string | null; repositories: Sub[] };

const setup = async (over: Partial<Pick<MachineRow, "runtime_features" | "enabled_team_ids">> = {}) => {
  const w = world();
  const machine = { ...FEATURES, runtime_features: [...FEATURES.runtime_features], enabled_team_ids: [...FEATURES.enabled_team_ids], ...over };
  w.machine(MCH, OWNER, machine);
  w.session();
  // NDF の答えが届く。values が undefined なら、まだ書いていない（NDF の既定の null）
  const report = (value: unknown = null, { place = SES as string, keys = [KEY], machineId = MCH }: { place?: string; keys?: string[]; machineId?: typeof MCH } = {}) =>
    ndfSettingReportsCreate(
      w.db,
      { machine_id: machineId, places: [] },
      {
        reading: { place, ndf_version: "12.20.2", definitions_digest: (keys.length === 1 ? "a" : "b").repeat(64), problem: null, values: [{ key: KEY, scope: value === null ? "default" : "repo", value: JSON.stringify(value), path: null, merged: [], unused: [] }], unknown: [], read_at: new Date(w.now.ms).toISOString() },
        definitions: keys.map(definition),
      },
      w.now.ms,
    );
  await report();
  await report(null, { place: "pc" });
  const queue = (over: Partial<SessionQueue>) =>
    w.table.seed("local", writeRow(sessionQueueCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, session_id: SES, queue: { command: "supervisor", status_version: "1", state: "running", concurrency: 1, running: 0, items: [], runs: [], ...over }, received_at: new Date(w.now.ms).toISOString(), expire_at: 1_900_000_000 }));
  const get = async (principal: Principal = human(OWNER)) => (await w.read(principal, "sub_patrols.get", { project_id: PRJ })) as unknown as { ok: boolean; item: Patrols };
  const api = async (principal?: Principal) => (await get(principal)).item.repositories.find((r) => r.repository === "acme/api")!;
  const update = (item: object = {}, principal: Principal = human(OWNER)) => w.call(principal, "sub_patrols.update", { project_id: PRJ, repository: "acme/api", value: { mode: "same_as_main" }, expected: { mode: "unset" }, ...item });
  const on = { machine_id: MCH, user_id: OWNER, ...machine };
  const hand = async () => (await ndfSettingsForMachine(w.db, on, w.now.ms)).repositories;
  const due = () => hasNdfSettingChanges(w.db, on, w.now.ms);
  const settle = (change_id: unknown, over: Partial<NdfPullResult>) => ndfSettingResultsCreate(w.db, on, { results: [], pulls: [{ change_id: String(change_id), state: "open", number: null, conflicts: [], problem: null, text: "", ...over }] }, w.now.ms);
  return { w, report, queue, get, api, update, hand, due, settle };
};

describe("値を変える", () => {
  it("メインのリポジトリの Pull Request にし、マージされるまでは変更中として、マージされた後は今の値として返す", async () => {
    const s = await setup();
    await s.report({ "acme/API": {} });
    const { item } = await s.update({ expected: { mode: "none" } });
    expect(item["state"]).toBe("pending");
    expect(await s.api()).toMatchObject({ value: { mode: "none" }, change: { value: { mode: "same_as_main" }, state: "pending", number: null } });
    expect(await s.hand()).toEqual({ enabled_team_ids: [TEAM], pulls: [{ change_id: item["change_id"], team_id: TEAM, repository: "acme/Web", number: null, changes: [], sub_patrol: { repository: "acme/api", value: { mode: "same_as_main" }, expected: { mode: "none" } } }] });
    await s.settle(item["change_id"], { number: 42 });
    expect(await s.api()).toMatchObject({ value: { mode: "none" }, change: { value: { mode: "same_as_main" }, state: "open", number: 42 } });
    // マージした値を NDF が読むまでは、今の値を先取りしない
    await s.settle(item["change_id"], { state: "merged", number: 42 });
    expect(await s.api()).toMatchObject({ value: { mode: "none" }, change: { state: "merged", number: 42 } });
    await s.report({ "acme/API": "same_as_main" });
    expect(await s.api()).toMatchObject({ value: { mode: "same_as_main" }, change: null });
  });

  it("選んだ種類と頻度も、そのまま渡して返す", async () => {
    const s = await setup();
    const value = { mode: "chosen", kinds: [{ kind: "discover", frequency: [{ trigger: "interval_seconds", every: 3_600 }] }, { kind: "docs", frequency: [] }] };
    await s.update({ value });
    expect((await s.hand())?.pulls[0]?.sub_patrol?.value).toEqual(value);
    expect(await s.api()).toMatchObject({ value: { mode: "unset" }, change: { value } });
    await s.report({ "acme/api": { discover: { interval_seconds: 3_600 }, docs: {} } });
    expect(await s.api()).toMatchObject({ value, change: null });
  });

  it("宛て先の値が違えば、その値を添えて失敗を返す。マージせずに閉じたら、今の値だけに戻る", async () => {
    const s = await setup();
    const first = await s.update();
    await s.hand();
    await s.settle(first.item["change_id"], { state: "conflict", conflicts: [{ key: KEY, current: "{}" }] });
    expect(await s.api()).toMatchObject({ value: { mode: "unset" }, change: { state: "conflict", current: { mode: "none" } } });
    const second = await s.update();
    await s.hand();
    await s.settle(second.item["change_id"], { number: 43 });
    await s.settle(second.item["change_id"], { state: "closed", number: 43 });
    expect(await s.api()).toMatchObject({ value: { mode: "unset" }, change: null });
  });

  it("変更中の値は、変えた人の PC が別でも、チームの人に返る。変えた人が見ていなくても、10 分ごとに状態を確かめる", async () => {
    const s = await setup();
    const { item } = await s.update();
    await s.hand();
    await s.settle(item["change_id"], { number: 42 });
    expect(await s.api(human(MEMBER))).toMatchObject({ value: null, change: { value: { mode: "same_as_main" }, state: "open", number: 42 } });
    s.w.now.ms += 300_000;
    expect(await s.due()).toBe(false);
    s.w.now.ms += 300_000;
    expect((await s.hand())?.pulls).toEqual([{ change_id: item["change_id"], team_id: TEAM, repository: "acme/Web", number: 42, changes: [] }]);
  });

  it("ndf設定の「最近の変更」には出さない", async () => {
    const s = await setup();
    await s.update();
    expect((await s.w.read(human(OWNER), "ndf_setting_changes.get", { machine_id: MCH })).item["pulls"]).toEqual([]);
  });

  it("操作の記録に、だれがどのキーを変えたかを残す", async () => {
    const s = await setup();
    await s.update();
    const audit = s.w.table.rows("audit").filter((row) => row["operation"] === "sub_patrols.update" && row["settings"] !== undefined);
    expect(audit).toMatchObject([{ pk: `PROJECT#${PRJ}`, settings: [{ scope: "repo", key: KEY, action: "add" }] }]);
  });
});

describe("値を読む", () => {
  it("今の値と次の巡回の時期を返す。計画が動いていなければ、時期を返さない", async () => {
    const s = await setup();
    await s.report({ "acme/api": "same_as_main" });
    s.queue({ sub_patrols: [{ repository: "acme/API", times: TIMES }] });
    expect((await s.get()).item).toMatchObject({ unavailable: null, repositories: [{ repository: "acme/api", value: { mode: "same_as_main" }, times: TIMES }, { repository: "acme/docs", value: { mode: "unset" }, times: null }] });
    s.queue({ state: "stopped", sub_patrols: [{ repository: "acme/API", times: TIMES }] });
    expect(await s.api()).toMatchObject({ times: null });
  });

  it("NDF の側で変えた値を、読み直したときに返す。変えたことの無い値を、サーバーから渡さない", async () => {
    const s = await setup();
    await s.report({ "acme/api": "same_as_main" });
    expect(await s.api()).toMatchObject({ value: { mode: "same_as_main" } });
    await s.report({ "acme/api": { stocktake: {} } });
    expect(await s.api()).toMatchObject({ value: { mode: "chosen", kinds: [{ kind: "stocktake", frequency: [] }] }, change: null });
    expect(await s.hand()).toBeUndefined();
  });

  it("見ている間は、nd ランタイムに読み直しを頼む", async () => {
    const s = await setup();
    await s.get();
    expect(s.w.table.rows("local").find((row) => row["sk"] === "NDF_VIEW")).toMatchObject({ pk: `MACHINE#${MCH}`, place: SES });
  });

  it.each<[string, (s: Awaited<ReturnType<typeof setup>>) => unknown, string]>([
    ["セッションの NDF がこの設定を受けない", (s) => s.report(null, { keys: ["queue.scope", "queue.sub_repository"] }), "sub_patrols_unsupported"],
    ["セッションの NDF が、前の印も知っている版", (s) => s.report(null, { keys: [KEY, "queue.sub_repository"] }), "sub_patrols_unsupported"],
    ["PC のイメージの NDF がこの設定を受けない", (s) => s.report(null, { place: "pc", keys: ["queue.scope", "queue.sub_repository"] }), "sub_patrols_unsupported"],
    ["動いているセッションが無い", (s) => s.w.session({ state: "stopped" }), "session_not_running"],
    ["メインのリポジトリのセッションが無い", (s) => s.w.session({ repository: "acme/api" }), "session_not_running"],
    ["NDF の答えの期限が過ぎた", (s) => (s.w.now.ms += 31 * 86_400_000), "ndf_setting_not_read"],
  ])("%sとき、選べない理由を返し、変更を受けない", async (_name, given, reason) => {
    const s = await setup();
    await given(s);
    expect((await s.get()).item.unavailable).toBe(reason);
    expect(await s.update()).toMatchObject(refusal(409, reason));
    expect((await s.get()).item.repositories.every(({ change }) => change === null)).toBe(true);
  });

  it("この変更を扱えない nd ランタイムでは、更新が要ると返し、変更を渡さない", async () => {
    const s = await setup({ runtime_features: ["repository_settings"] });
    expect((await s.get()).item.unavailable).toBe("runtime_outdated");
    expect(await s.update()).toMatchObject(refusal(409, "runtime_outdated"));
  });
});

describe("変えられる人と読める人", () => {
  it("チームのオーナーでない人は、自分のセッションから値を読めるが、変えられない", async () => {
    const s = await setup();
    s.w.machine(MEMBER_MCH, MEMBER, { ...FEATURES, runtime_features: [...FEATURES.runtime_features], enabled_team_ids: [TEAM] });
    s.w.session({ machine_id: MEMBER_MCH, session_id: MEMBER_SES });
    await s.report({ "acme/api": "same_as_main" }, { place: MEMBER_SES, machineId: MEMBER_MCH });
    await s.report(null, { place: "pc", machineId: MEMBER_MCH });
    expect(await s.api(human(MEMBER))).toMatchObject({ value: { mode: "same_as_main" } });
    expect(await s.update({ value: { mode: "none" }, expected: { mode: "same_as_main" } }, human(MEMBER))).toMatchObject({ ok: false, status: 403 });
    expect(await s.api()).toMatchObject({ change: null });
  });

  it("委任からは変えられない", async () => {
    const s = await setup();
    expect(await s.update({}, delegation(OWNER))).toMatchObject({ reason: "human_only" });
  });

  it("プロジェクトを見られない人には、値・変更中の値・番号・リポジトリのどれも返さず、変更も受けない", async () => {
    const s = await setup();
    const { item } = await s.update();
    await s.hand();
    await s.settle(item["change_id"], { number: 4242 });
    const answers = [await s.get(human(OUTSIDER)), await s.update({ value: { mode: "none" } }, human(OUTSIDER))];
    // 無いプロジェクトへの答えと同じ
    const missing = await s.w.read(human(OUTSIDER), "sub_patrols.get", { project_id: `prj_${uuid(0x77)}` });
    expect(answers).toMatchObject([refusal(404, "not_found"), refusal(404, "not_found")]);
    expect(answers[0]).toEqual(missing);
    expect(JSON.stringify(answers)).not.toMatch(/acme|4242|same_as_main/);
    expect(await s.api()).toMatchObject({ change: { value: { mode: "same_as_main" }, number: 4242 } });
  });

  it.each([["メインのリポジトリ", "acme/web"], ["登録の無いリポジトリ", "acme/none"]])("%sの値は変えない", async (_name, repository) => {
    const s = await setup();
    expect(await s.update({ repository })).toMatchObject(refusal(409, "repo_not_in_project"));
    expect(await s.hand()).toBeUndefined();
  });
});

it("同じ種類を 2 回書いた値は断る", async () => {
  const s = await setup();
  const discover = { kind: "discover", frequency: [] };
  expect(await s.update({ value: { mode: "chosen", kinds: [discover, discover] } })).toMatchObject(refusal(409, "ndf_setting_invalid"));
});

it("一般の ndf設定の変更では、オブジェクトの値のキーを断る", async () => {
  const s = await setup();
  const create = await s.w.call(human(OWNER), "ndf_setting_pulls.create", { project_id: PRJ, machine_id: MCH, place: SES, changes: [{ key: KEY, value: '{"acme/api":"same_as_main"}', expected: null }] });
  expect(create).toMatchObject(refusal(409, "ndf_setting_not_allowed"));
  expect(await s.hand()).toBeUndefined();
});
