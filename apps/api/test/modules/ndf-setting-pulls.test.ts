import type { NdfPullResult } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { authStatesCodec, type MachineRow, type NdfSettingDefinition } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import { describe, expect, it } from "vitest";
import { hasNdfSettingChanges, ndfSettingResultsCreate, ndfSettingsForMachine } from "../../src/modules/local/ndf-setting-changes.ts";
import { prepareToCreate } from "../../src/modules/local/ndf-setting-pulls.ts";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { delegation, human, INC, MCH, MCH2, MEMBER, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// ndf設定のリポジトリの変更（#752。detail/ndf-settings.md の「リポジトリの変更」）。キーの名前は作り物

const DAY_MS = 86_400_000;
const definition = (over: Partial<NdfSettingDefinition> = {}): NdfSettingDefinition => ({ key: "sample.limit", description: "", description_en: null, unit: null, class: "normal", scopes: ["pc", "repo"], pending: false, settable: true, rule: { type: "integer", minimum: 1 }, ...over });
const DEFINITIONS = [definition(), definition({ key: "sample.mode", rule: { type: "string", enum: ["low", "high"] } }), definition({ key: "sample.hook", class: "command", rule: { type: "string" } }), definition({ key: "sample.pc", scopes: ["pc"] })];
const LIMIT = { key: "sample.limit", value: "31415", expected: "27182" };

const setup = async (over: Partial<Pick<MachineRow, "runtime_features" | "enabled_team_ids">> = {}) => {
  const w = world();
  const machine: Pick<MachineRow, "containers" | "runtime_version" | "runtime_features" | "enabled_team_ids"> = { containers: "ready", runtime_version: "2026.1216.2230", runtime_features: ["repository_settings"], ...over };
  w.machine(MCH, OWNER, machine);
  w.session();
  const define = (place: string, definitions: NdfSettingDefinition[]) => ndfSettingReportsCreate(w.db, { machine_id: MCH, places: [] }, { reading: { place, ndf_version: "12.4.2", definitions_digest: (place === "pc" ? "a" : "b").repeat(64), problem: null, values: [], unknown: [], read_at: new Date(w.now.ms).toISOString() }, definitions }, w.now.ms);
  await define("pc", DEFINITIONS);
  const create = (item: object = {}, principal: Principal = human(OWNER)) => w.call(principal, "ndf_setting_pulls.create", { project_id: PRJ, machine_id: MCH, place: SES, changes: [LIMIT], ...item });
  const get = async () => (await w.read(human(OWNER), "ndf_setting_changes.get", { machine_id: MCH })).item as { repository_writable: boolean; pulls: Record<string, unknown>[] };
  const on = { machine_id: MCH, user_id: OWNER, ...machine };
  const hand = async () => (await ndfSettingsForMachine(w.db, on, w.now.ms)).repositories;
  const due = () => hasNdfSettingChanges(w.db, on, w.now.ms);
  const report = (change_id: unknown, over: Partial<NdfPullResult>) => ndfSettingResultsCreate(w.db, on, { results: [], pulls: [{ change_id: String(change_id), state: "open", number: null, conflicts: [], problem: null, text: "", ...over }] }, w.now.ms);
  return { w, define, create, get, hand, due, report };
};

describe("Pull Request にする変更", () => {
  it("まとめて 1 つの変更として残し、PC に渡す。結果の番号を返し、見ている間だけ状態を確かめ、マージまで追う", async () => {
    const s = await setup();
    const { item } = await s.create({ changes: [LIMIT, { key: "sample.mode", value: null, expected: '"low"' }] });
    expect(item["state"]).toBe("pending");
    expect(await s.get()).toMatchObject({ repository_writable: true, pulls: [{ change_id: item["change_id"], repository: "acme/Web", state: "pending", number: null, changes: [{ key: "sample.limit", value: "31415" }, { key: "sample.mode", value: null }] }] });
    expect(await s.due()).toBe(true);
    expect(await s.hand()).toEqual({ enabled_team_ids: [TEAM], pulls: [{ change_id: item["change_id"], team_id: TEAM, repository: "acme/Web", number: null, changes: [LIMIT, { key: "sample.mode", value: null, expected: '"low"' }] }] });
    // 結果が届くまでは、起き直した PC へもう一度渡す
    expect((await s.hand())?.pulls).toHaveLength(1);
    await s.report(item["change_id"], { number: 42 });
    expect((await s.get()).pulls).toMatchObject([{ state: "open", number: 42 }]);
    s.w.now.ms += 61_000;
    expect(await s.due()).toBe(false);
    await s.w.read(human(OWNER), "ndf_settings.list", { machine_id: MCH, place: SES });
    expect(await s.due()).toBe(true);
    expect((await s.hand())?.pulls).toEqual([{ change_id: item["change_id"], team_id: TEAM, repository: "acme/Web", number: 42, changes: [] }]);
    await s.report(item["change_id"], { state: "open", number: 42 });
    expect(await s.due()).toBe(false);
    // 状態の確かめの失敗で、開いている Pull Request を失敗にしない
    await s.report(item["change_id"], { state: "failed", problem: "clone_failed" });
    expect((await s.get()).pulls).toMatchObject([{ state: "open", number: 42 }]);
    await s.report(item["change_id"], { state: "merged", number: 42 });
    expect((await s.get()).pulls).toMatchObject([{ state: "merged", number: 42 }]);
  });

  it("宛て先の値が変わっていたら、今の値を返す", async () => {
    const s = await setup();
    const { item } = await s.create();
    await s.hand();
    await s.report(item["change_id"], { state: "conflict", conflicts: [{ key: "sample.limit", current: "9" }] });
    expect((await s.get()).pulls).toMatchObject([{ state: "conflict", conflicts: [{ key: "sample.limit", current: "9" }] }]);
    expect(await s.due()).toBe(false);
  });

  it("渡す前だけ取り下げられる。30 日渡せなければ期限切れにする", async () => {
    const s = await setup();
    const withdraw = (change_id: unknown) => s.w.call(human(OWNER), "ndf_setting_changes.withdraw", { machine_id: MCH, change_id }, false);
    const first = await s.create();
    expect(await withdraw(first.item["change_id"])).toMatchObject({ ok: true, item: { state: "withdrawn" } });
    expect(await s.hand()).toBeUndefined();
    const second = await s.create();
    await s.hand();
    expect(await withdraw(second.item["change_id"])).toMatchObject(refusal(409, "ndf_setting_change_started"));
    s.w.now.ms += 31 * DAY_MS;
    expect([await s.due(), (await s.get()).pulls[0]?.["state"]]).toEqual([false, "expired"]);
  });

  it("渡す前に席かリポジトリの登録が外れたら、渡さずに閉じる。チームの移動の間は待つ", async () => {
    const s = await setup();
    await s.create();
    s.w.project(PRJ, TEAM, { transfer_in_progress: `trf_${uuid(1)}` });
    expect([await s.hand(), (await s.get()).pulls[0]?.["state"]]).toEqual([undefined, "pending"]);
    s.w.project(PRJ, OTHER_TEAM);
    expect(await s.hand()).toBeUndefined();
    expect((await s.get()).pulls).toMatchObject([{ state: "failed", problem: "repo_not_allowed" }]);
    expect(await s.due()).toBe(false);
  });
});

// プロジェクトに足したリポジトリの .ndf/ の用意（#1601。detail/ndf-settings.md の「.ndf/ の用意」）
describe(".ndf/ の用意", () => {
  const FEATURES = { runtime_features: ["repository_settings" as const, "repository_prepare" as const] };
  const prepared = async (over: Parameters<typeof setup>[0] = FEATURES) => {
    const s = await setup(over);
    const github = (state: "ready" | "unset", machine_id = MCH) =>
      s.w.table.seed("local", writeRow(authStatesCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id, items: [{ kind: "github", name: null, state, usage_percent: null, resets_at: null }], reported_at: new Date(s.w.now.ms).toISOString() }));
    github("ready");
    await writeAtomically(s.w.db, [prepareToCreate(s.w.clock, { userId: OWNER, projectId: PRJ, repository: "acme/Web" })]);
    return { ...s, github };
  };

  it("持ち主の PC に渡し、Pull Request の番号を残して、マージまで追う", async () => {
    const s = await prepared();
    expect(await s.due()).toBe(true);
    const handed = await s.hand();
    expect(handed).toMatchObject({ enabled_team_ids: [TEAM], pulls: [{ team_id: TEAM, repository: "acme/Web", number: null, changes: [], prepare: true }] });
    const id = handed!.pulls[0]!.change_id;
    await s.report(id, { number: 42 });
    expect((await s.get()).pulls).toMatchObject([{ change_id: id, repository: "acme/Web", prepare: true, state: "open", number: 42 }]);
    expect(await s.due()).toBe(false);
    s.w.now.ms += 61_000;
    await s.w.read(human(OWNER), "ndf_settings.list", { machine_id: MCH, place: SES });
    expect((await s.hand())?.pulls).toEqual([{ change_id: id, team_id: TEAM, repository: "acme/Web", number: 42, changes: [] }]);
    await s.report(id, { state: "merged", number: 42 });
    expect((await s.get()).pulls).toMatchObject([{ state: "merged" }]);
  });

  it("渡した PC のほかには渡さない", async () => {
    const s = await prepared();
    const other = { ...FEATURES, containers: "ready" as const, runtime_version: "2026.1216.2230" };
    s.w.machine(MCH2, OWNER, other);
    s.github("ready", MCH2);
    const on = { machine_id: MCH2, user_id: OWNER, ...other };
    expect(await hasNdfSettingChanges(s.w.db, on, s.w.now.ms)).toBe(true);
    await s.hand();
    expect(await hasNdfSettingChanges(s.w.db, on, s.w.now.ms)).toBe(false);
    expect((await s.hand())?.pulls).toHaveLength(1);
  });

  it.each([
    ["用意を知らない版の PC", { runtime_features: ["repository_settings" as const] }],
    ["プロジェクトのチームに使用しない PC", { ...FEATURES, enabled_team_ids: [OTHER_TEAM] }],
  ])("%sには渡さず、受け取れる PC を待つ", async (_name, over) => {
    const s = await prepared(over);
    expect([await s.due(), await s.hand(), (await s.get()).pulls[0]?.["state"]]).toEqual([false, undefined, "pending"]);
  });

  it("GitHub にログインするまで待ってから渡す", async () => {
    const s = await prepared();
    s.github("unset");
    expect([await s.due(), await s.hand()]).toEqual([false, undefined]);
    s.github("ready");
    expect((await s.hand())?.pulls).toHaveLength(1);
  });

  it("渡す前にリポジトリの登録が外れたら、渡さずに閉じる", async () => {
    const s = await prepared();
    s.w.project(PRJ, OTHER_TEAM);
    expect(await s.hand()).toBeUndefined();
    expect((await s.get()).pulls).toMatchObject([{ state: "failed", problem: "repo_not_allowed" }]);
  });
});

// プロジェクトの Dockerfile（#1576。detail/project-images.md の「編集のしかた」）。リポジトリの変更と同じ行で PC へ渡す
describe("プロジェクトの Dockerfile", () => {
  const TEXT = "FROM ${ND_SESSION_IMAGE}\nUSER root\nRUN apt-get install -y graphviz\n";
  const SEEN = "a".repeat(64);
  const FEATURES = { runtime_features: ["repository_settings" as const, "session_dockerfile" as const] };

  it("主リポジトリのセッションから、Dockerfile だけの変更を残して PC へ渡す。宛て先の中身が違えば、最も新しい変更にその中身を返す", async () => {
    const s = await setup(FEATURES);
    const { item: first } = await s.create({ changes: [], dockerfile: { content: TEXT, expected: null } });
    await s.hand();
    await s.report(first["change_id"], { state: "conflict", dockerfile_conflict: { current: "FROM ${ND_SESSION_IMAGE}\n" } });
    expect((await s.get()).pulls).toMatchObject([{ change_id: first["change_id"], changes: [], dockerfile: "write", state: "conflict", dockerfile_conflict: { current: "FROM ${ND_SESSION_IMAGE}\n" } }]);
    const { item: second } = await s.create({ changes: [LIMIT], dockerfile: { content: null, expected: SEEN } });
    expect(await s.hand()).toEqual({ enabled_team_ids: [TEAM], pulls: [{ change_id: second["change_id"], team_id: TEAM, repository: "acme/Web", number: null, changes: [LIMIT], dockerfile: { content: null, expected: SEEN } }] });
    await s.report(second["change_id"], { state: "conflict", dockerfile_conflict: { current: null } });
    const [newest, older] = (await s.get()).pulls;
    expect(newest).toMatchObject({ dockerfile: "remove", dockerfile_conflict: { current: null } });
    expect(older).not.toHaveProperty("dockerfile_conflict");
  });

  it.each([
    ["サブのリポジトリ", { repository: "acme/api" }, { content: TEXT, expected: null }, FEATURES, 409, "ndf_setting_invalid"],
    ["共通のイメージでない FROM", {}, { content: "FROM alpine\n", expected: null }, FEATURES, 409, "ndf_setting_invalid"],
    ["無いと見ていたものを消す", {}, { content: null, expected: null }, FEATURES, 409, "ndf_setting_changed"],
    ["Dockerfile を受けられない nd ランタイム", {}, { content: TEXT, expected: null }, {}, 409, "runtime_outdated"],
  ])("%sは断り、何も残さない", async (_name, session, dockerfile, machine, status, reason) => {
    const s = await setup(machine);
    s.w.session(session);
    expect(await s.create({ changes: [], dockerfile })).toMatchObject(refusal(status, reason));
    expect((await s.get()).pulls).toEqual([]);
  });

  it("何も変えない変更は断る。操作の記録には、ファイルの場所と追加・変更・削除だけを残す", async () => {
    const s = await setup(FEATURES);
    expect(await s.create({ changes: [] })).toMatchObject(refusal(409, "ndf_setting_invalid"));
    await s.create({ changes: [], dockerfile: { content: TEXT, expected: SEEN } });
    const row = s.w.table.rows("audit").find((r) => r["operation"] === "ndf_setting_pulls.create" && r["item_index"] !== undefined && r["result"] !== undefined && JSON.stringify(r).includes("session.Dockerfile"));
    expect(row).toMatchObject({ settings: [{ scope: "repo", key: ".ndf/session.Dockerfile", action: "change" }] });
    expect(JSON.stringify(s.w.table.rows("audit"))).not.toContain("graphviz");
  });
});

describe("守り", () => {
  it.each([
    [{ changes: [{ ...LIMIT, key: "sample.none" }] }, 409, "ndf_setting_not_allowed"],
    [{ changes: [LIMIT, { key: "sample.hook", value: '"rm"', expected: null }] }, 409, "ndf_setting_not_allowed"],
    [{ changes: [{ ...LIMIT, key: "sample.pc" }] }, 409, "ndf_setting_not_allowed"],
    [{ changes: [{ ...LIMIT, value: "0" }] }, 409, "ndf_setting_invalid"],
    [{ changes: [LIMIT, LIMIT] }, 409, "ndf_setting_invalid"],
    [{ changes: [{ key: "sample.limit", value: null, expected: null }] }, 409, "ndf_setting_changed"],
    [{ place: `ses_${uuid(0x99)}` }, 404, "not_found"],
    [{ machine_id: MCH2 }, 404, "not_found"],
    [{ project_id: OTHER_PRJ }, 404, "not_found"],
  ])("%j は断り、何も残さない", async (item, status, reason) => {
    const s = await setup();
    s.w.machine(MCH2, MEMBER);
    expect(await s.create(item)).toMatchObject(refusal(status, reason));
    expect((await s.get()).pulls).toEqual([]);
  });

  it("セッションの中から定義を偽っても、書けるキーは増えない", async () => {
    const s = await setup();
    await s.define(SES, [definition({ key: "sample.hook", rule: { type: "string" } })]);
    expect(await s.create({ changes: [{ key: "sample.hook", value: '"rm"', expected: null }] })).toMatchObject(refusal(409, "ndf_setting_not_allowed"));
  });

  it("相談のセッション・登録の無いリポジトリ・使用しないチーム・機能の無い nd ランタイムは断る", async () => {
    const s = await setup();
    s.w.session({ consultation: { theme_id: `thm_${uuid(1)}`, web: false } });
    expect(await s.create()).toMatchObject(refusal(404, "not_found"));
    s.w.session({ repository: "acme/none" });
    expect(await s.create()).toMatchObject(refusal(409, "repo_not_in_project"));
    const off = await setup({ enabled_team_ids: [] });
    expect(await off.create()).toMatchObject(refusal(409, "team_not_enabled"));
    const old = await setup({ runtime_features: ["consultation"] });
    expect(await old.create()).toMatchObject(refusal(409, "runtime_outdated"));
    expect((await old.get()).repository_writable).toBe(false);
  });

  // NOTE: 現状固定（#3428）。期待値の根拠は今の実装の出力である
  it("定義を読めていなければ断る。Dockerfile の理由は、設定の値の理由より先に返す（現状固定）", async () => {
    const s = await setup({ runtime_features: ["repository_settings", "session_dockerfile"] });
    s.w.now.ms += 30 * DAY_MS;
    expect(await s.create()).toMatchObject(refusal(409, "ndf_setting_not_read"));
    expect(await s.create({ dockerfile: { content: null, expected: null } })).toMatchObject(refusal(409, "ndf_setting_changed"));
    expect((await s.get()).pulls).toEqual([]);
  });

  // NOTE: 現状固定（#3428）。期待値の根拠は今の実装の出力である
  it("操作の記録は、設定の値の後に Dockerfile を並べ、消す変更は remove、無かったものは add にする（現状固定）", async () => {
    const recorded = async (item: object) => {
      const s = await setup({ runtime_features: ["repository_settings", "session_dockerfile"] });
      await s.create(item);
      return s.w.table.rows("audit").find((r) => r["operation"] === "ndf_setting_pulls.create" && r["item_index"] !== undefined)?.["settings"];
    };
    const path = ".ndf/session.Dockerfile";
    expect(await recorded({ changes: [{ ...LIMIT, value: null }], dockerfile: { content: null, expected: "a".repeat(64) } })).toMatchObject([{ key: "sample.limit", action: "remove" }, { key: path, action: "remove" }]);
    expect(await recorded({ changes: [], dockerfile: { content: "FROM ${ND_SESSION_IMAGE}\n", expected: null } })).toMatchObject([{ key: path, action: "add" }]);
  });

  it("ほかの人と委任は断る。所有PC の変更の操作では、リポジトリを変えられない", async () => {
    const s = await setup();
    expect(await s.create({}, human(MEMBER))).toMatchObject(refusal(404, "not_found"));
    expect(await s.create({}, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await s.w.call(human(OWNER), "ndf_setting_changes.create", { machine_id: MCH, scope: "repo", ...LIMIT })).toMatchObject({ ok: false, status: 400 });
  });

  it("操作の記録は、プロジェクトの区切りに、変えたキーと追加・変更・削除を残す。値は残らない", async () => {
    const s = await setup();
    await s.create({ changes: [LIMIT, { key: "sample.mode", value: '"high"', expected: null }] });
    const row = s.w.table.rows("audit").find((r) => r["operation"] === "ndf_setting_pulls.create" && r["item_index"] !== undefined);
    expect(row).toMatchObject({ pk: `PROJECT#${PRJ}`, actor: { user_id: OWNER }, settings: [{ scope: "repo", key: "sample.limit", action: "change" }, { scope: "repo", key: "sample.mode", action: "add" }] });
    // ID は乱数の 16 進なので、値の数字が ID の中に偶然現れても当たらないよう、前後が 16 進の文字でないものだけを値とみなす
    expect(JSON.stringify(s.w.table.rows("audit"))).not.toMatch(/(?<![0-9a-f])(?:31415|27182)(?![0-9a-f])|high/i);
  });
});
