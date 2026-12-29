import type { NdfSettingDefinition } from "@nd-factory/contracts/rows/local";
import { type ImportSettingChange, settingPlanCodec, type SettingPlanChange, settingPlanKey, type SettingPlanRow } from "@nd-factory/contracts/rows/local/setting-proposals";
import { destinationCodec } from "@nd-factory/contracts/rows/notices";
import { githubInstallationCodec } from "@nd-factory/contracts/rows/projects";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import { describe, expect, it } from "vitest";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { planWrites } from "../../src/modules/local/setting-plans.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { delegation, human, INC, MCH, MEMBER, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// どのセッションにも結ばない、設定の控えの取り込みの案（#2139。docs/nd-factory/detail/settings-backup.md の「取り込みの案」）。
// 確定だけを見るので、案の行は行を書く部品で直に置く（差分から案を作る操作は setting-plans-import-create.test.ts）

const ME = human(OWNER);
const AT = new Date(T0).toISOString();
const DST = `dst_${uuid(0x70)}`;
const TOKEN = `${"ghp_"}${"x".repeat(36)}`;
const NAMES = { team: null, project: null, machine: null };
const MISMATCH = refusal(409, "state_mismatch");
const INVALID = refusal(400, "item_invalid");
const base = { schema_version: 1, version: 1, incarnation: INC } as const;

const definition = (key: string, scopes: NdfSettingDefinition["scopes"], type: "integer" | "string"): NdfSettingDefinition => ({ key, description: "", description_en: null, unit: null, class: "normal", scopes, pending: false, settable: true, rule: { type } });
const DEFINITIONS = [definition("run.repairs", ["user"], "integer"), definition("notify.slack_channel", ["user"], "string"), definition("example.pc_only", ["pc"], "string")];

const app = {
  installation: async () => ({ account: "acme", suspended: false, repositories: ["new-site", "extra", "shared"].map((name, k) => ({ repository_id: k + 1, name: `acme/${name}`, private: true })) }),
} as unknown as GithubApp;

type Planned = readonly [change: ImportSettingChange, before?: SettingPlanChange["before"]];

async function setup() {
  const logs: string[] = [];
  const w = world({ github: app, logSink: (line) => logs.push(line), notices: { send: async () => "sent", secrets: {} as never } });
  w.table.seed("projects", writeRow(githubInstallationCodec, { ...base, team_id: TEAM, user_id: OWNER, installation_id: 1001, repository_ids: [1, 2, 3], linked_at: AT }));
  w.table.seed("notices", writeRow(destinationCodec, { ...base, destination_id: DST, user_id: OWNER, kind: "slack", secret_name: "acme/notify/x", fingerprint: "a".repeat(64), last4: "abcd", state: "active", created_at: AT }));
  await ndfSettingReportsCreate(w.db, { machine_id: MCH, places: [] }, { reading: { place: "pc", ndf_version: "12.7.0", definitions_digest: "a".repeat(64), problem: null, values: [], unknown: [], read_at: AT }, definitions: DEFINITIONS }, w.now.ms);
  const plan = async (...planned: readonly Planned[]) => {
    const changes = planned.map(([change, before = {}]) => ({ change, before, names: NAMES, state: "open" as const }));
    const { planId, writes } = await planWrites(w.db, { iso: () => new Date(w.now.ms).toISOString(), epochMs: () => (w.now.ms += 1) } as never, { user_id: OWNER, changes });
    expect((await writeAtomically(w.db, writes)).ok).toBe(true);
    return planId;
  };
  // 行を書く部品の型では書けない中身が、行に混ざった場合
  const tampered = async (change: SettingPlanChange["change"], before: SettingPlanChange["before"] = {}) => {
    const plan_id = `spl_${uuid(0x99)}` as SettingPlanRow["plan_id"];
    w.table.seed("local", writeRow(settingPlanCodec, { ...base, user_id: OWNER, plan_id, direct: false, changes: [{ change, before, names: NAMES, state: "open" }], created_at: AT, updated_at: AT, expire_at: T0 / 1000 + 86_400 }));
    return plan_id;
  };
  const apply = (plan_id: string, index: number, change: object, principal = ME) => w.call(principal, "setting_plans.apply", { plan_id, index, change });
  const list = async (item: object = {}, principal = ME) => w.read(principal, "setting_plans.list", item);
  const rows = () => JSON.stringify((["local", "teams", "projects", "users", "notices"] as const).map((table) => w.table.rows(table)));
  const userValues = async () => (await w.read(ME, "ndf_setting_changes.get", { machine_id: MCH })).item["user_values"];
  return { ...w, logs, plan, tampered, apply, list, rows, userValues };
}

const REPAIRS: Planned = [{ kind: "ndf_user_setting", key: "run.repairs", value: "4" }, { value: null }];
const CHANNEL: Planned = [{ kind: "ndf_user_setting", key: "notify.slack_channel", value: '"dev"' }, { value: null }];
const RECEIVING = { show_details: false, digest: false, digest_hours: [9, 13, 17] };

describe("取り込みの案を確定する", () => {
  it("どの種類も、確定した項目だけが変わり、確定しない項目は変わらない", async () => {
    const w = await setup();
    const planned: Planned[] = [
      REPAIRS,
      [{ kind: "account", time_zone: "Asia/Tokyo", color_theme: "dark-modern" }, { time_zone: "UTC", color_theme: "standard" }],
      [{ kind: "notification_target", destination_id: DST, show_details: true, digest: true, digest_hours: [8, 20] }, RECEIVING],
      [{ kind: "solo_team_create", name: "ndf-home" }],
      [{ kind: "team_create", name: "acme-sales" }],
      [{ kind: "repository_add", project_id: PRJ, github_repo: "acme/extra" }],
      [{ kind: "shared_document_place", project_id: PRJ, github_repo: "acme/shared" }, { github_repo: null }],
      [{ kind: "project_rename", project_id: PRJ, name: "acme-shop" }, { name: "acme-web" }],
      CHANNEL,
    ];
    const plan = await w.plan(...planned);
    for (const [index, [change]] of planned.slice(0, -1).entries()) expect(await w.apply(plan, index, change), change.kind).toMatchObject({ ok: true, item: { plan_id: plan, index } });

    expect(await w.userValues()).toEqual([{ key: "run.repairs", value: "4" }]);
    expect(w.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" })).toMatchObject({ time_zone: "Asia/Tokyo", color_theme: "dark-modern" });
    expect((await w.read(ME, "notification_targets.list", {})).items).toMatchObject([{ destination_id: DST, show_details: true, digest: true, digest_hours: [8, 20] }]);
    const teams = (await w.read(ME, "teams.list", {})).items;
    expect(teams).toEqual(expect.arrayContaining([expect.objectContaining({ name: "ndf-home", solo: true }), expect.objectContaining({ name: "acme-sales" })]));
    expect((await w.read(ME, "repositories.list", { project_id: PRJ })).items.map((repository) => repository["github_repo"])).toContain("acme/extra");
    expect((await w.read(ME, "projects.get", { project_id: PRJ })).item).toMatchObject({ name: "acme-shop", shared_document_repository: "acme/shared" });
    const [shown] = (await w.list()).items;
    expect((shown!["changes"] as { state: string }[]).map(({ state }) => state)).toEqual([...Array(8).fill("applied"), "open"]);
    expect(await w.apply(plan, 0, REPAIRS[0])).toEqual(MISMATCH);
  });

  it("作るプロジェクトのチームは、本人が確定で選ぶ。選ばなければ作らず、持ち主でないチームは断る（P2）", async () => {
    const w = await setup();
    const change = { kind: "project_create", name: "新しいサイト", primary_repository: "acme/new-site" } as const;
    const plan = await w.plan([change]);
    const before = w.rows();
    expect(await w.apply(plan, 0, change)).toEqual(MISMATCH);
    expect(await w.apply(plan, 0, { ...change, team_id: OTHER_TEAM })).toEqual(refusal(404, "not_found"));
    expect(w.rows()).toBe(before);
    expect(await w.apply(plan, 0, { ...change, team_id: TEAM })).toMatchObject({ ok: true, item: { project_id: expect.stringMatching(/^prj_/) } });
    // 案の行にチームが書いてあっても、人が選んだことにしない
    const assigned = { ...change, team_id: TEAM, primary_repository: "acme/extra" } as const;
    expect(await w.apply(await w.tampered(assigned), 0, assigned)).toEqual(INVALID);
  });

  it("案と違う値と、案を書いた後にほかで変わった値は、確定しない", async () => {
    const w = await setup();
    const plan = await w.plan(REPAIRS, [{ kind: "account", time_zone: "Asia/Tokyo" }, { time_zone: "Europe/Paris" }], [{ kind: "project_rename", project_id: PRJ, name: "acme-shop" }, { name: "acme-web" }]);
    const before = w.rows();
    expect(await w.apply(plan, 0, { ...REPAIRS[0], value: "5" })).toEqual(MISMATCH);
    expect(await w.apply(plan, 1, { kind: "account", time_zone: "Asia/Tokyo" })).toEqual(MISMATCH);
    expect(await w.apply(plan, 2, { kind: "project_rename", project_id: PRJ, name: "ほかの名前" })).toEqual(MISMATCH);
    expect(w.rows()).toBe(before);
  });

  // 現状固定（#3392）
  it("案を書いた後に無くなったチームとプロジェクトの変更は、404 で断り、何も書かない", async () => {
    const w = await setup();
    const [team_id, project_id] = [`team_${uuid(0x90)}`, `prj_${uuid(0x91)}`];
    const planned: readonly Planned[] = [
      [{ kind: "team_rename", team_id, name: "acme-dev" }, { name: "acme" }],
      [{ kind: "project_rename", project_id, name: "acme-shop" }, { name: "acme-web" }],
      [{ kind: "project_create", name: "acme-docs", primary_repository: "acme/new-site" } as ImportSettingChange],
    ];
    const plan = await w.plan(...planned);
    const before = w.rows();
    for (const [index, [change]] of planned.entries()) expect(await w.apply(plan, index, change.kind === "project_create" ? { ...change, team_id } : change), change.kind).toEqual(refusal(404, "not_found"));
    expect(w.rows()).toBe(before);
  });
});

describe("取り込まない値", () => {
  it("端末と PC に固有の値は、案の行に混ざっていても確定しない（I43）", async () => {
    const w = await setup();
    const mixed: Parameters<typeof w.tampered>[] = [
      [{ kind: "machine_concurrency", machine_id: MCH, container: 4, machine: null }, { container: null, machine: null }],
      [{ kind: "machine_team", machine_id: MCH, team_id: TEAM, use: "off_stop" }, { use: "on" }],
      [{ kind: "ndf_user_setting", key: "notify.slack_channel", value: JSON.stringify(MCH) }, { value: null }],
      [{ kind: "ndf_user_setting", key: "notify.slack_channel", value: JSON.stringify("https://nd.example.com/") }, { value: null }],
      [{ kind: "team_create", name: SES }],
    ];
    for (const [change, before] of mixed) {
      const plan = await w.tampered(change, before);
      const kept = w.rows();
      expect(await w.apply(plan, 0, change), JSON.stringify(change)).toMatchObject(INVALID);
      expect(w.rows()).toBe(kept);
    }
    // 所有PC のスコープだけのキーは、ふだんの操作が NDF の定義で断る
    const pcOnly: Planned = [{ kind: "ndf_user_setting", key: "example.pc_only", value: '"x"' }, { value: null }];
    expect(await w.apply(await w.plan(pcOnly), 0, pcOnly[0])).toEqual(refusal(409, "ndf_setting_not_allowed"));
    expect(await w.userValues()).toEqual([]);
  });

  it("秘密の値は、案の行に混ざっても確定で送られても取り込まず、応答・ログ・操作の記録に出ない", async () => {
    const w = await setup();
    // \u で書いた文字は、値の JSON を読むまで秘密の形に見えない
    const secret = { kind: "ndf_user_setting", key: "notify.slack_channel", value: `"\\u0067${TOKEN.slice(1)}"` } as const;
    const answers = [await w.apply(await w.tampered(secret, { value: null }), 0, secret)];
    expect(answers).toEqual([INVALID]);
    const plan = await w.plan(CHANNEL);
    answers.push(await w.apply(plan, 0, { ...CHANNEL[0], value: JSON.stringify(TOKEN) }));
    expect(answers[1]).toEqual(MISMATCH);
    // 取り込んだ後も、記録に残るのはスコープとキーと変え方だけで、値は残らない
    const done = await w.apply(plan, 0, CHANNEL[0]);
    expect(done).toMatchObject({ ok: true });
    const audits = w.table.rows("audit");
    expect(audits).toEqual(expect.arrayContaining([expect.objectContaining({ operation: "setting_plans.apply", setting: { scope: "user", key: "notify.slack_channel", action: "add" } })]));
    const seen = JSON.stringify([answers, done, w.logs, audits]);
    expect(seen).not.toContain(TOKEN.slice(1));
    expect(seen).not.toContain('\\"dev\\"');
    expect(await w.userValues()).toEqual([{ key: "notify.slack_channel", value: '"dev"' }]);
  });
});

describe("どのセッションにも結ばない", () => {
  it("新しい取り込みの案は、まだ確定していない前の取り込みの案だけを置き換え、セッションの案とは互いに置き換えない", async () => {
    const w = await setup();
    const session = async () => {
      const { planId, writes } = await planWrites(w.db, { iso: () => AT, epochMs: () => (w.now.ms += 1) } as never, { user_id: OWNER, machine_id: MCH, session_id: SES, changes: [{ change: { kind: "team_create", name: "x" }, before: {}, names: NAMES, state: "open" }] });
      await writeAtomically(w.db, writes);
      return planId;
    };
    const bound = await session();
    const first = await w.plan(REPAIRS);
    const second = await w.plan(REPAIRS, CHANNEL);
    expect(w.table.row("local", settingPlanKey({ user_id: OWNER, plan_id: first }))).toBeUndefined();
    const inSession = { machine_id: MCH, session_id: SES };
    expect((await w.list(inSession)).items).toMatchObject([{ plan_id: bound, ...inSession }]);
    const { items } = await w.list();
    expect(items.map((plan) => plan["plan_id"])).toEqual([second]);
    expect(items[0]).not.toHaveProperty("session_id");
    // 1 件でも確定した案は残す
    await w.apply(second, 0, REPAIRS[0]);
    const third = await w.plan(CHANNEL);
    const rebound = await session();
    expect((await w.list()).items.map((plan) => plan["plan_id"])).toEqual([third, second]);
    expect((await w.list(inSession)).items.map((plan) => plan["plan_id"])).toEqual([rebound]);
  });

  it("ほかの人には見えず、委任からは読むことも確定もできない", async () => {
    const w = await setup();
    const plan = await w.plan([{ kind: "project_rename", project_id: OTHER_PRJ, name: "x" }], REPAIRS);
    expect((await w.list({}, human(MEMBER))).items).toEqual([]);
    expect(await w.list({}, delegation(OWNER))).toEqual(refusal(404, "not_found"));
    expect(await w.apply(plan, 1, REPAIRS[0], human(MEMBER))).toEqual(refusal(404, "not_found"));
    expect(await w.apply(plan, 1, REPAIRS[0], delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    // 本人でも、見えないプロジェクトは変えられない（I46）
    expect(await w.apply(plan, 0, { kind: "project_rename", project_id: OTHER_PRJ, name: "x" })).toEqual(refusal(404, "not_found"));
  });
});
