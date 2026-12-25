import { importSettingChange, sessionSettingChange, settingChange, settingPlanCodec, type SettingPlanChange, type SettingPlanRow } from "@nd-factory/contracts/rows/local/setting-proposals";
import { githubInstallationCodec, projectCodec } from "@nd-factory/contracts/rows/projects";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { describe, expect, it } from "vitest";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { delegation, human, INC, MCH, MEMBER, MEMBER_MCH, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// 設定の案の読み出し・確定・元に戻す（#1598。docs/nd-factory/detail/api.md の「設定の案」）。案の受け取りのテストは setting-plans-create.test.ts にあり、ここでは案の行を直に置く

const NOT_FOUND = refusal(404, "not_found");
const MISMATCH = refusal(409, "state_mismatch");
const ME = human(OWNER);
const PLAN = `spl_${uuid(0x80)}`;
const at = (ms: number) => new Date(ms).toISOString();

type Change = SettingPlanChange["change"];
type Planned = readonly [change: Change, before?: SettingPlanChange["before"]];

const app = {
  installation: async () => ({ account: "acme", suspended: false, repositories: [{ repository_id: 1, name: "acme/new-site", private: true }] }),
} as unknown as GithubApp;

const setup = () => {
  const logs: string[] = [];
  const w = world({ github: app, logSink: (line) => logs.push(line) });
  w.table.seed("projects", writeRow(githubInstallationCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, user_id: OWNER, installation_id: 1001, repository_ids: [1], linked_at: at(T0) }));
  const plan = (planned: readonly Planned[], over: Partial<SettingPlanRow> = {}) => {
    const changes = planned.map(([change, before = {}]): SettingPlanChange => ({ change, before, names: { team: null, project: null, machine: null }, state: over.direct === true ? "applied" : "open" }));
    w.table.seed("local", writeRow(settingPlanCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, plan_id: PLAN, machine_id: MCH, session_id: SES, direct: false, changes, created_at: at(T0), updated_at: at(T0), expire_at: T0 / 1000 + 86_400, ...over }));
  };
  const list = (principal = ME, item: object = {}) => w.read(principal, "setting_plans.list", { machine_id: MCH, session_id: SES, ...item });
  const apply = (index: number, change: object, principal = ME) => w.call(principal, "setting_plans.apply", { plan_id: PLAN, index, change });
  const revert = (principal = ME) => w.call(principal, "setting_plans.revert", { plan_id: PLAN });
  const states = async () => ((await list()).items[0]!["changes"] as { state: string }[]).map((change) => change.state);
  const user = () => w.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" }) as Record<string, unknown>;
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as Record<string, unknown>;
  const audits = () => w.table.rows("audit") as Record<string, unknown>[];
  // 案の行と設定の行の全部。断った確定が何も書かないことを見る
  const rows = () => JSON.stringify((["local", "teams", "projects", "users"] as const).map((table) => w.table.rows(table)));
  return { ...w, logs, plan, list, apply, revert, states, user, machineRow, audits, rows };
};

const RENAME_TEAM: Planned = [{ kind: "team_rename", team_id: TEAM, name: "acme-dev" }, { name: "acme" }];
const RENAME_PROJECT: Planned = [{ kind: "project_rename", project_id: PRJ, name: "acme-shop" }, { name: "acme-web" }];

describe("設定の案を確定する", () => {
  it("チームとプロジェクトの作成と名前・アカウント・PC の設定を、1 件ずつ確定すると変わる", async () => {
    const w = setup();
    const planned: Planned[] = [
      [{ kind: "team_create", name: "acme-sales" }],
      RENAME_TEAM,
      [{ kind: "project_create", team_id: TEAM, name: "新しいサイト", primary_repository: "acme/new-site" }],
      RENAME_PROJECT,
      [{ kind: "account", display_name: "acme-owner", time_zone: "Asia/Tokyo" }, { display_name: "acme-dev", time_zone: "UTC" }],
      [{ kind: "machine_team", machine_id: MCH, team_id: TEAM, use: "off_keep" }, { use: "on" }],
      [{ kind: "machine_concurrency", machine_id: MCH, container: 4, machine: 8 }, { container: null, machine: null }],
    ];
    w.plan(planned);
    expect(await w.states()).toEqual(Array(7).fill("open"));

    // 人が案の名前を直してから確定できる
    expect(await w.apply(0, { kind: "team_create", name: "営業" })).toMatchObject({ ok: true, item: { plan_id: PLAN, index: 0, team_id: expect.stringMatching(/^team_/) } });
    for (const [index, [change]] of planned.entries()) if (index > 0) expect(await w.apply(index, change), change.kind).toMatchObject({ ok: true, item: { plan_id: PLAN, index } });

    expect((await w.read(ME, "teams.list", {})).items.map((team) => team["name"]).sort()).toEqual(["acme-dev", "営業"]);
    expect((await w.read(ME, "projects.list", {})).items.map((project) => project["name"]).sort()).toEqual(["acme-shop", "新しいサイト"]);
    expect(w.user()).toMatchObject({ display_name: "acme-owner", time_zone: "Asia/Tokyo" });
    expect(w.machineRow()).toMatchObject({ container_concurrency: 4, machine_concurrency: 8 });
    expect(w.machineRow()["enabled_team_ids"]).not.toContain(TEAM);
    expect(await w.states()).toEqual(Array(7).fill("applied"));
    // どの案を確定し、どの対象を変えたかは操作の記録に残り、案の中身の名前は記録にもログにも出ない
    const targets = w.audits().filter((row) => row["operation"] === "setting_plans.apply").map((row) => row["target_ids"]);
    expect(targets).toEqual(expect.arrayContaining([expect.arrayContaining([PLAN, PRJ]), expect.arrayContaining([PLAN, MCH])]));
    for (const name of ["営業", "acme-shop", "acme-owner"]) expect(JSON.stringify([w.audits(), w.logs])).not.toContain(name);
  });

  it("無い番号・案と違う種類や対象や項目・もう確定した変更は、確定しない", async () => {
    const w = setup();
    w.plan([RENAME_PROJECT, [{ kind: "account", time_zone: "Asia/Tokyo" }, { time_zone: "UTC" }]]);
    const before = w.rows();
    expect(await w.apply(2, RENAME_PROJECT[0])).toEqual(MISMATCH);
    expect(await w.apply(0, { kind: "team_create", name: "acme" })).toEqual(MISMATCH);
    expect(await w.apply(0, { ...RENAME_PROJECT[0], project_id: OTHER_PRJ })).toEqual(MISMATCH);
    expect(await w.apply(1, { kind: "account", time_zone: "Asia/Tokyo", display_name: "x" })).toEqual(MISMATCH);
    expect(w.rows()).toBe(before);

    expect(await w.apply(0, RENAME_PROJECT[0])).toMatchObject({ ok: true });
    expect(await w.apply(0, { ...RENAME_PROJECT[0], name: "2 回目" })).toEqual(MISMATCH);
    expect((await w.read(ME, "projects.get", { project_id: PRJ })).item["name"]).toBe("acme-shop");
  });

  it("案を書いた後にほかで値が変わっていれば、確定しない", async () => {
    const w = setup();
    w.plan([RENAME_PROJECT]);
    const { version } = (await w.read(ME, "projects.get", { project_id: PRJ })).item;
    expect(await w.call(ME, "projects.update", { project_id: PRJ, name: "ほかの名前", version }, false)).toMatchObject({ ok: true });
    expect(await w.apply(0, RENAME_PROJECT[0])).toEqual(MISMATCH);
    expect((await w.read(ME, "projects.get", { project_id: PRJ })).item["name"]).toBe("ほかの名前");
  });

  it("指したセッションの案だけを新しい順に出す。期限を過ぎた案は出さず、確定もできない", async () => {
    const w = setup();
    const [later, other] = [`spl_${uuid(0x81)}`, `spl_${uuid(0x82)}`];
    w.plan([RENAME_TEAM]);
    w.plan([RENAME_TEAM], { plan_id: later as SettingPlanRow["plan_id"] });
    w.plan([RENAME_TEAM], { plan_id: other as SettingPlanRow["plan_id"], session_id: `ses_${uuid(0x83)}` as SettingPlanRow["session_id"] });
    expect((await w.list()).items.map((plan) => plan["plan_id"])).toEqual([later, PLAN]);
    w.now.ms += 86_401_000;
    expect((await w.list()).items).toEqual([]);
    expect(await w.apply(0, RENAME_TEAM[0])).toEqual(NOT_FOUND);
  });
});

describe("本人の権限を超えない（I46）", () => {
  it("ほかのチーム・プロジェクト・PC の変更は、無いものと同じ 404 で断り、何も書かない", async () => {
    const changes = (team_id: string, project_id: string, machine_id: string) =>
      [
        { kind: "team_rename", team_id, name: "x" },
        { kind: "project_create", team_id, name: "x", primary_repository: "acme/new-site" },
        { kind: "project_rename", project_id, name: "x" },
        { kind: "machine_team", machine_id: MCH, team_id, use: "on" },
        { kind: "machine_concurrency", machine_id, container: 1, machine: null },
      ].map((change): Planned => [settingChange.parse(change)]);
    for (const planned of [changes(OTHER_TEAM, OTHER_PRJ, MEMBER_MCH), changes(`team_${uuid(0x90)}`, `prj_${uuid(0x91)}`, `mch_${uuid(0x92)}`)]) {
      const w = setup();
      w.plan(planned);
      const before = w.rows();
      for (const [index, [change]] of planned.entries()) expect(await w.apply(index, change), change.kind).toEqual(NOT_FOUND);
      expect(w.rows()).toBe(before);
    }
  });

  it("持ち主でなくなったチームの変更は、フロントと同じ理由で断る", async () => {
    const w = setup();
    w.plan([RENAME_TEAM]);
    w.seat(TEAM, OWNER, "member");
    expect(await w.apply(0, RENAME_TEAM[0])).toEqual(refusal(403, "role_insufficient"));
    await w.unseat(TEAM, OWNER);
    expect(await w.apply(0, RENAME_TEAM[0])).toEqual(NOT_FOUND);
  });

  it("登録できないリポジトリ・項目の無いアカウントの変更・知らない時刻帯は断り、案は確定を待つまま残る", async () => {
    const w = setup();
    const create: Change = { kind: "project_create", team_id: TEAM, name: "x", primary_repository: "acme/unknown" };
    w.plan([[create], [{ kind: "account" }], [{ kind: "account", time_zone: "UTC" }, { time_zone: "UTC" }]]);
    const before = w.rows();
    expect(await w.apply(0, create)).toEqual(refusal(409, "repository_not_allowed"));
    expect(await w.apply(1, { kind: "account" })).toMatchObject({ ok: false, reason: "item_invalid" });
    expect(await w.apply(2, { kind: "account", time_zone: "Nowhere/City" })).toMatchObject({ ok: false, reason: "item_invalid" });
    expect(w.rows()).toBe(before);
  });
});

describe("確定は、本人の操作だけで起きる（I47）", () => {
  it("ほかの人と委任からは、案を読めず、確定も「元に戻す」もできない", async () => {
    const w = setup();
    w.plan([[{ kind: "account", color_theme: "dark-modern" }, { color_theme: "standard" }]], { direct: true });
    const before = w.rows();
    for (const principal of [human(MEMBER), delegation(OWNER)]) expect(await w.list(principal)).toEqual(NOT_FOUND);
    expect(await w.revert(human(MEMBER))).toEqual(NOT_FOUND);
    expect(await w.revert(delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    w.plan([RENAME_TEAM]);
    expect(await w.apply(0, RENAME_TEAM[0], human(MEMBER))).toEqual(NOT_FOUND);
    expect(await w.apply(0, RENAME_TEAM[0], delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await w.states()).toEqual(["open"]);
    w.plan([[{ kind: "account", color_theme: "dark-modern" }, { color_theme: "standard" }]], { direct: true });
    expect(w.rows()).toBe(before);
  });

  it("人に限ったままの操作は、案の種類に無い", () => {
    const kinds = [
      { kind: "project_transfer", project_id: PRJ, team_id: TEAM },
      { kind: "project_rename", project_id: PRJ, team_id: TEAM, name: "x" },
      { kind: "seat_update", team_id: TEAM, role: "owner" },
      { kind: "invitation_delete", team_id: TEAM },
      { kind: "machine_create", name: "x" },
      { kind: "approval_answer", answer: "approved" },
      { kind: "secret", name: "ACME_API_TOKEN", value: "example-secret-value" },
    ];
    for (const change of kinds) expect(settingChange.safeParse(change).success, change.kind).toBe(false);
    const session = ["team_create", "team_rename", "project_create", "project_rename", "account", "machine_team", "machine_concurrency", "session_create"];
    // 割り当てと見られる範囲を変える種類と、消すと戻せない種類
    const human = ["project_transfer", "project_transfer_accept", "project_archive", "invitation_create", "shared_document_place", "work_repository_create", "work_repository_update", "work_repository_delete", "account_delete", "team_delete", "machine_delete", "session_delete"];
    // シークレットは、値の欄の無い secret_entry だけがある（packages/contracts/test/secret-entry.test.ts）
    expect(sessionSettingChange.options.map((option) => option.shape.kind.value)).toEqual([...session, ...human, "secret_entry"]);
    // 行にはこのほかに PC から転送の案と、設定の控えから取り込むときだけの種類があるが、設定の案の経路では受けない
    const imported = ["ndf_user_setting", "notification_target", "solo_team_create", "repository_add"];
    expect(settingChange.options.map((option) => option.shape.kind.value)).toEqual([...session, ...human, "secret_entry", "secret_transfer", ...imported]);
    // 取り込みの案は、PC とセッションを指す種類と PC から転送を持たない
    expect(importSettingChange.options.map((option) => option.shape.kind.value)).toEqual(["team_create", "team_rename", "project_create", "project_rename", "account", ...imported, "shared_document_place"]);
  });

  it("プロジェクトのチームへの割り当ては、案の確定でも変わらない（P2）", async () => {
    const w = setup();
    w.plan([RENAME_PROJECT]);
    expect(await w.apply(0, { ...RENAME_PROJECT[0], team_id: OTHER_TEAM })).toMatchObject({ ok: false, reason: "item_invalid" });
    expect(await w.apply(0, RENAME_PROJECT[0])).toMatchObject({ ok: true });
    const row = projectCodec.latest.schema.parse(w.table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" }));
    expect(row).toMatchObject({ name: "acme-shop", current_team_id: TEAM });
    // 割り当てを移す操作は、今までどおり委任から呼べない
    expect(await w.call(delegation(OWNER), "project_transfers.create", { project_id: PRJ, to_team_id: OTHER_TEAM, version: row.version })).toMatchObject({ status: 403, reason: "human_only" });
  });
});

describe("元に戻す", () => {
  const LIGHT: Planned = [{ kind: "account", color_theme: "dark-modern", conversation_language: "en" }, { color_theme: "standard", conversation_language: "ja" }];
  // 確定なしの変更が済んだ状態。フロントと同じ操作で値を変え、direct の案を置く
  const changed = async () => {
    const w = setup();
    const { version } = w.user();
    expect(await w.call(ME, "users.update", { display_name: "acme-dev", locale: "ja", time_zone: "UTC", color_theme: "dark-modern", conversation_language: "en", version }, false)).toMatchObject({ ok: true });
    w.plan([LIGHT], { direct: true });
    return w;
  };

  it("確定なしで変えたものを前の値に戻す。2 回は戻さず、確定の操作では動かない", async () => {
    const w = await changed();
    expect(await w.apply(0, LIGHT[0])).toEqual(MISMATCH);
    expect(await w.revert()).toMatchObject({ ok: true, item: { plan_id: PLAN } });
    expect(w.user()).toMatchObject({ color_theme: "standard", conversation_language: "ja" });
    expect(await w.states()).toEqual(["reverted"]);
    expect(await w.revert()).toEqual(MISMATCH);
  });

  it("変えた後にほかで値が変わっていれば、上書きしない", async () => {
    const w = await changed();
    const { version } = w.user();
    await w.call(ME, "users.update", { display_name: "acme-dev", locale: "ja", time_zone: "UTC", color_theme: "quiet-light", version }, false);
    expect(await w.revert()).toEqual(MISMATCH);
    expect(w.user()["color_theme"]).toBe("quiet-light");
  });

  it("確定を待つ案と、確定した案は戻さない", async () => {
    const w = setup();
    w.plan([RENAME_TEAM]);
    expect(await w.revert()).toEqual(MISMATCH);
    await w.apply(0, RENAME_TEAM[0]);
    expect(await w.revert()).toEqual(MISMATCH);
  });
});
