import { writeRow } from "@nd-factory/contracts/row-codec";
import { accountGroupsCodec } from "@nd-factory/contracts/rows/account-groups";
import { type NdfSettingDefinition, type NdfUserSettingsRow, ndfUserSettingsCodec } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { type SecretRow, secretWriterOf } from "@nd-factory/contracts/rows/secrets";
import { teamCodec } from "@nd-factory/contracts/rows/teams";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { SETTINGS_BACKUP_OPERATIONS } from "../../../../packages/contracts/src/operations/settings-backups.ts";
import { describe, expect, it } from "vitest";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { settingsBackupGet, settingsBackupUpdate, settingsBackupWanted } from "../../src/modules/local/settings-backups.ts";
import { type BackupFiles, BY, COMMIT, fakeBackupGithub } from "./settings-backup-github.ts";
import { delegation, human, id, INC, MCH, MEMBER, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, type Result, TEAM, uuid, world } from "./world.ts";

// settings_backups.get。別のサーバーが書いた控えを読み、このサーバーの今の設定との差分を返す
// （docs/nd-factory/detail/settings-backup.md の「控えとの差分」、I38・I43。#2120）。偽の表と偽の GitHub の上で動かす

const AT = "2026-12-01T00:00:00.000Z";
const HOME = id("prj", 0x30);
const [THERE_TEAM, THERE_PRJ] = [id("team", 0x901), id("prj", 0x901)];
const TOKEN = `${"ghp_"}${"x".repeat(36)}`;
const base = { schema_version: 1, version: 1, incarnation: INC } as const;

const definition = (key: string, scopes: NdfSettingDefinition["scopes"], type: "integer" | "string"): NdfSettingDefinition =>
  ({ key, description: "", description_en: null, unit: null, class: "normal", scopes, pending: false, settable: true, rule: { type } });
const DEFINITIONS = [definition("run.repairs", ["user"], "integer"), definition("notify.slack_mention", ["user"], "string"), definition("notify.slack_channel", ["user"], "string"), definition("example.pc_only", ["pc"], "string")];

async function setup(files: BackupFiles | null, { visibility = "PRIVATE", isRead = true } = {}) {
  const asked: string[] = [];
  const lines: string[] = [];
  const github = fakeBackupGithub(() => files, { visibility, asked });
  const w = world({ github, logSink: (line) => lines.push(line) });
  w.project(HOME, TEAM);
  w.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: id("repo", 0x30), project_id: HOME, github_repo: "acme/ndf-home", installation_id: 1001, primary: true, added_at: AT }));
  w.table.seed("users", writeRow(userCodec, { ...base, user_id: OWNER, login_count: 1, display_name: "acme-dev", language: "ja", time_zone: "Asia/Tokyo", created_at: AT, work_project_id: HOME }));
  if (isRead) await ndfSettingReportsCreate(w.db, { machine_id: MCH, places: [] }, { reading: { place: "pc", ndf_version: "12.7.0", definitions_digest: "a".repeat(64), problem: null, values: [], unknown: [], read_at: AT }, definitions: DEFINITIONS }, w.now.ms);
  const settings = (values: NdfUserSettingsRow["values"]) => w.table.seed("local", writeRow(ndfUserSettingsCodec, { ...base, user_id: OWNER, values, updated_at: AT }));
  let n = 0x700;
  const secret = (holder_id: string, name: string, over: Partial<SecretRow> = {}) => {
    const row = { ...base, secret_id: `sec_${uuid((n += 1))}`, holder_id, name, kind: "env", delivery: "ask", has_value: true, updated_by: OWNER, updated_at: AT, ...over } as unknown as SecretRow;
    w.table.seed("secrets", writeRow(secretWriterOf(row), row));
  };
  const groups = (...ids: string[]) => w.table.seed("users", writeRow(accountGroupsCodec, { ...base, user_id: OWNER, default_name: "acme-first", groups: ids.map((group_id) => ({ group_id, name: "acme-client" })) }));
  const get = (me = human(OWNER), project_id: string = HOME): Promise<Result> => w.read(me, "settings_backups.get", { project_id });
  const got = async () => {
    const result = await get();
    expect(SETTINGS_BACKUP_OPERATIONS[0].result.safeParse(result).error).toBeUndefined();
    return result.item as { backup: { state: string; written_at: string | null }; files: object[]; differences: object[]; secrets: object[]; refused: object[]; commit: string | null };
  };
  // nd ランタイムが中身を受け取り、結果を返すまで。書いたか止めた時刻を返す
  const report = async (state: "written" | "stopped") => {
    const machine = { machine_id: MCH, user_id: OWNER };
    expect(await settingsBackupWanted(w.db, machine, w.now.ms)).toBe(true);
    const { backup } = await settingsBackupGet(github, w.db, machine, w.now.ms);
    const outcome = state === "written" ? ({ state, commit: COMMIT, pull_number: 7 } as const) : ({ state, pull_number: 7 } as const);
    expect(await settingsBackupUpdate(w.db, machine, { digest: backup!.digest, outcome }, w.now.ms)).toBe("recorded");
    return new Date(w.now.ms).toISOString();
  };
  return { ...w, asked, lines, settings, secret, groups, get, got, report };
}

const project = (over: object = {}) => ({ project_id: THERE_PRJ, team_id: THERE_TEAM, name: "acme-web", repositories: [{ github_repo: "acme/web", primary: true }, { github_repo: "acme/api", primary: false }, { github_repo: "acme/docs", primary: false }], ...over });

describe("控えとの差分", () => {
  it("今と違うユーザーのスコープの ndf設定とアカウントの設定だけを、今の値とともに返す", async () => {
    const s = await setup({
      ndf_user: [{ key: "notify.slack_channel", value: '"dev"' }, { key: "run.repairs", value: "4" }],
      account: [{ key: "language", value: "en" }, { key: "time_zone", value: "Asia/Tokyo" }, { key: "notification", kind: "slack", show_details: true, digest: false, digest_hours: [9] }],
    });
    s.settings([{ key: "notify.slack_channel", value: '"dev"' }, { key: "run.repairs", value: "3" }]);
    const item = await s.got();
    expect(item.commit).toBe(COMMIT);
    expect(item.differences).toEqual([
      { file: "ndf_user", index: 1, key: "run.repairs", current: "3", current_withheld: false, backup: "4" },
      { file: "account", index: 0, current: [{ key: "language", value: "ja" }], backup: { key: "language", value: "en" } },
      { file: "account", index: 2, current: [], backup: { key: "notification", kind: "slack", show_details: true, digest: false, digest_hours: [9] } },
    ]);
    expect(item.files).toEqual([
      { file: "ndf_user", state: "read", ...BY },
      { file: "account", state: "read", ...BY },
      { file: "teams", state: "missing" },
      { file: "projects", state: "missing" },
      { file: "secrets", state: "missing" },
    ]);
  });

  it("ID の違うサーバーでも、同じ名前のチームと同じメインのリポジトリのプロジェクトは引き当て、同じなら差分に出さない", async () => {
    const s = await setup({ teams: [{ team_id: THERE_TEAM, name: "acme" }], projects: [project()] });
    expect((await s.got()).differences).toEqual([]);
  });

  it("プロジェクトの違いを返す。当たるチームへ割り当て済みなら、人に確定を求めない", async () => {
    const s = await setup({ teams: [{ team_id: THERE_TEAM, name: "acme" }], projects: [project({ name: "acme-site", shared_documents: "acme/shared" })] });
    expect((await s.got()).differences).toMatchObject([{ file: "projects", index: 0, current: { project_id: PRJ, name: "acme-web" }, backup: { name: "acme-site", shared_documents: "acme/shared" }, team_to_confirm: null }]);
  });

  it("このサーバーに無いプロジェクトのチームへの割り当ては、取り込む中身に入れず、人が確定するものとして返す（P2）", async () => {
    const other = id("prj", 0x902);
    const s = await setup({
      teams: [{ team_id: THERE_TEAM, name: "acme-sales" }, { team_id: id("team", 0x902), name: "acme" }],
      projects: [project({ repositories: [{ github_repo: "acme/new", primary: true }] }), project({ project_id: other, team_id: id("team", 0x902), repositories: [{ github_repo: "acme/other", primary: true }] })],
    });
    const { differences } = await s.got();
    expect(differences).toEqual([
      { file: "teams", index: 0, current: null, current_withheld: false, backup: { team_id: THERE_TEAM, name: "acme-sales" } },
      { file: "projects", index: 0, current: null, current_withheld: false, backup: { name: "acme-web", repositories: [{ github_repo: "acme/new", primary: true }] }, team_to_confirm: { backup_team: "acme-sales", team_id: null } },
      { file: "projects", index: 1, current: null, current_withheld: false, backup: { name: "acme-web", repositories: [{ github_repo: "acme/other", primary: true }] }, team_to_confirm: { backup_team: "acme", team_id: TEAM } },
    ]);
  });

  it("本人が持ち主でないチームのプロジェクトは、同じリポジトリでも引き当てず、あることを示さない", async () => {
    const s = await setup({ projects: [project({ repositories: [{ github_repo: "acme/hidden", primary: true }] })] });
    const hidden = id("prj", 0x903);
    s.project(hidden, OTHER_TEAM);
    s.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: id("repo", 0x903), project_id: hidden, github_repo: "acme/hidden", installation_id: 1001, primary: true, added_at: AT }));
    const item = await s.got();
    expect(item.differences).toMatchObject([{ file: "projects", current: null, team_to_confirm: { team_id: null } }]);
    expect(JSON.stringify(item)).not.toContain(hidden);
  });

  it("シークレットは、値の登録が無いものと渡し方の違うものを、名前・置き場・渡し方だけで返す", async () => {
    const common = { kind: "env", delivery: "ask" };
    const s = await setup({
      teams: [{ team_id: THERE_TEAM, name: "acme" }],
      projects: [project()],
      secrets: [
        { holder: "user", name: "NPM_TOKEN", ...common, project_ids: [THERE_PRJ] },
        { holder: "user", name: "SAME_KEY", ...common, project_ids: [THERE_PRJ] },
        { holder: "team", team_id: THERE_TEAM, name: "TEAM_KEY", kind: "env", delivery: "always", project_ids: [] },
        { holder: "project", project_id: THERE_PRJ, name: "DB_PASSWORD", ...common },
      ],
    });
    s.secret(OWNER, "SAME_KEY", { project_ids: [PRJ] });
    s.secret(TEAM, "TEAM_KEY", { project_ids: [] });
    // 名前だけがあり、値がまだ無い
    s.secret(PRJ, "DB_PASSWORD", { team_id: TEAM, has_value: false });
    const item = await s.got();
    expect(item.differences).toEqual([]);
    expect(item.secrets).toEqual([
      { index: 0, name: "NPM_TOKEN", ...common, holder: "user", holder_name: null, projects: ["acme-web"], registered: false },
      { index: 2, name: "TEAM_KEY", kind: "env", delivery: "always", holder: "team", holder_name: "acme", projects: [], registered: true },
      { index: 3, name: "DB_PASSWORD", ...common, holder: "project", holder_name: "acme-web", projects: [], registered: false },
    ]);
  });

  it("コミットの無いリポジトリでは、控えが無いとだけ返す", async () => {
    const item = await (await setup(null)).got();
    expect(item).toMatchObject({ commit: null, differences: [], secrets: [], refused: [] });
    expect(item.files).toHaveLength(5);
  });

  it("読むだけで、設定の行も控えの状態の行も変えない", async () => {
    const s = await setup({ ndf_user: [{ key: "run.repairs", value: "4" }] });
    const tables = ["local", "users", "teams", "projects", "secrets", "notices"] as const;
    const before = JSON.stringify(tables.map((name) => s.table.rows(name)));
    await s.got();
    expect(JSON.stringify(tables.map((name) => s.table.rows(name)))).toBe(before);
  });
});

describe("引き当ての分岐（現状固定）", () => {
  const common = { kind: "env", delivery: "ask" };

  it("数の ID がどちらにもあれば、リポジトリの名前が変わっていても同じとみなす", async () => {
    const renamed = (github_id: number) => [project({ repositories: [{ github_id, github_repo: "acme/old-name", primary: true }] })];
    const s = await setup({ teams: [{ team_id: THERE_TEAM, name: "acme" }], projects: renamed(42) });
    const here = id("prj", 0x904);
    s.project(here, TEAM);
    s.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: id("repo", 0x904), project_id: here, github_repo: "acme/new-name", github_id: 42, installation_id: 1001, primary: true, added_at: AT }));
    expect((await s.got()).differences).toEqual([]);
  });

  it("メインのリポジトリの無いプロジェクトは、ID が違えば引き当てない", async () => {
    const s = await setup({ projects: [project({ repositories: [{ github_repo: "acme/web", primary: false }] })] });
    expect((await s.got()).differences).toMatchObject([{ file: "projects", current: null, team_to_confirm: { backup_team: null, team_id: null } }]);
  });

  it("引き当てられないチームとプロジェクトのシークレットは、置き場の名前を出さず、登録が無いものとして返す", async () => {
    const [team_id, project_id] = [id("team", 0x905), id("prj", 0x905)];
    const s = await setup({
      secrets: [
        { holder: "team", team_id, name: "TEAM_KEY", ...common, project_ids: [project_id] },
        { holder: "project", project_id, name: "DB_PASSWORD", ...common },
        { holder: "user", name: "NPM_TOKEN", ...common, project_ids: [project_id] },
      ],
    });
    expect((await s.got()).secrets).toEqual([
      { index: 0, name: "TEAM_KEY", ...common, holder: "team", holder_name: null, projects: [null], registered: false },
      { index: 1, name: "DB_PASSWORD", ...common, holder: "project", holder_name: null, projects: [], registered: false },
      { index: 2, name: "NPM_TOKEN", ...common, holder: "user", holder_name: null, projects: [null], registered: false },
    ]);
  });

  it("登録済みでも、渡すプロジェクトか種類が違えば返し、同じプロジェクトのシークレットは返さない", async () => {
    const s = await setup({
      teams: [{ team_id: THERE_TEAM, name: "acme" }],
      projects: [project()],
      secrets: [
        { holder: "user", name: "NPM_TOKEN", ...common, project_ids: [THERE_PRJ] },
        { holder: "project", project_id: THERE_PRJ, name: "DB_PASSWORD", ...common },
      ],
    });
    s.secret(OWNER, "NPM_TOKEN", { project_ids: [] });
    s.secret(PRJ, "DB_PASSWORD", { team_id: TEAM });
    expect((await s.got()).secrets).toEqual([{ index: 0, name: "NPM_TOKEN", ...common, holder: "user", holder_name: null, projects: ["acme-web"], registered: true }]);
  });
});

describe("アカウントグループの違う、同じ名前のシークレット", () => {
  const [GROUP, OTHER_GROUP] = [`acg_${uuid(1)}`, `acg_${uuid(0x901)}`] as const;
  const common = { name: "NPM_TOKEN", kind: "env", delivery: "ask" };
  const item = (account_group?: string) => ({ holder: "user", ...common, project_ids: [], ...(account_group === undefined ? {} : { account_group }) });
  const toRegister = (index: number, account_group?: string) => ({ index, ...common, holder: "user", holder_name: null, projects: [], registered: false, ...(account_group === undefined ? {} : { account_group }) });

  it("値を登録してあるものは返さず、もう片方だけを登録し直すものとして返す。どちらも duplicated にせず、グループの名前を返さない", async () => {
    const s = await setup({ secrets: [item(), item(GROUP), item("any")] });
    s.groups(GROUP);
    s.secret(OWNER, "NPM_TOKEN", { project_ids: [] });
    s.secret(OWNER, "NPM_TOKEN", { project_ids: [], account_group: GROUP, has_value: false });
    s.secret(OWNER, "NPM_TOKEN", { project_ids: [], account_group: "any" });
    const got = await s.got();
    expect(got).toMatchObject({ secrets: [toRegister(1, GROUP)], refused: [] });
    expect(JSON.stringify(got)).not.toMatch(/acme-first|acme-client/);
  });

  it("グループの欄の無い前からの控えは、初めのアカウントグループのものとして比べる", async () => {
    const s = await setup({ secrets: [item()] });
    s.groups(GROUP);
    s.secret(OWNER, "NPM_TOKEN", { project_ids: [], account_group: GROUP });
    expect((await s.got()).secrets).toEqual([toRegister(0)]);
    s.secret(OWNER, "NPM_TOKEN", { project_ids: [] });
    expect((await s.got()).secrets).toEqual([]);
  });

  it("このサーバーに無いグループの ID は、同じ名前の値があっても、グループを選んで登録し直すものとして返す", async () => {
    const s = await setup({ secrets: [item(), item(OTHER_GROUP)] });
    s.groups(GROUP);
    s.secret(OWNER, "NPM_TOKEN", { project_ids: [] });
    s.secret(OWNER, "NPM_TOKEN", { project_ids: [], account_group: GROUP });
    expect(await s.got()).toMatchObject({ secrets: [toRegister(1, "choose")], refused: [] });
  });

  it("同じグループの同じ名前の 2 つ目は、今までどおり duplicated にする", async () => {
    const s = await setup({ secrets: [item(GROUP), item(GROUP)] });
    expect((await s.got()).refused).toEqual([{ file: "secrets", index: 1, reason: "duplicated", key: null }]);
  });
});

describe("控えの状態", () => {
  const values = (value: string) => [{ key: "run.repairs", value }];

  it("1 度も書いていなければ、まだ書いていないと返し、書いた時刻は無い", async () => {
    expect((await (await setup(null)).got()).backup).toEqual({ state: "pending", written_at: null });
  });

  it("書いた後は、書いた時刻を返す。PC が比べ直す前でも、設定が変わればその場で「まだ書いていない」になり、元に戻せば「書いた」に戻る", async () => {
    const s = await setup({});
    s.settings(values("3"));
    const written_at = await s.report("written");
    s.now.ms += 1_000;
    expect((await s.got()).backup).toEqual({ state: "written", written_at });
    const before = JSON.stringify(s.table.rows("local").filter((row) => row["sk"] === "SETTINGS_BACKUP"));
    s.settings(values("4"));
    expect((await s.got()).backup).toEqual({ state: "pending", written_at });
    expect(JSON.stringify(s.table.rows("local").filter((row) => row["sk"] === "SETTINGS_BACKUP"))).toBe(before);
    s.settings(values("3"));
    expect((await s.got()).backup).toEqual({ state: "written", written_at });
  });

  it("ほかで変わって止まった控えは、設定が変わっても止まったままで、前に書いた時刻を返す", async () => {
    const s = await setup({});
    s.settings(values("3"));
    const written_at = await s.report("written");
    s.settings(values("4"));
    s.now.ms += 11 * 60_000;
    await s.report("stopped");
    s.settings(values("5"));
    expect((await s.got()).backup).toEqual({ state: "stopped", written_at });
  });

  it("別の ndf-home に変えた後は、前のリポジトリの状態と時刻を出さない", async () => {
    const s = await setup({});
    await s.report("written");
    const next = id("prj", 0x31);
    s.project(next, TEAM);
    s.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: id("repo", 0x31), project_id: next, github_repo: "acme/ndf-home-2", installation_id: 1001, primary: true, added_at: AT }));
    s.table.seed("users", writeRow(userCodec, { ...base, user_id: OWNER, login_count: 1, display_name: "acme-dev", language: "ja", time_zone: "Asia/Tokyo", created_at: AT, work_project_id: next }));
    expect(await s.get(human(OWNER), next)).toMatchObject({ ok: true, item: { backup: { state: "pending", written_at: null } } });
  });
});

describe("取り込めない項目", () => {
  it("端末と PC に固有の値は、控えに混ざっていても差分に出ず、理由が返る（I43）", async () => {
    const s = await setup({
      ndf_user: [{ key: "notify.slack_channel", value: JSON.stringify(MCH) }, { key: "example.pc_only", value: '"acme-pc"' }, { key: "run.repairs", value: "4" }],
      account: [{ key: "notification", kind: "web_push", show_details: false, digest: false, digest_hours: [9], destination_id: `dst_${uuid(0x72)}` }],
      teams: [{ team_id: THERE_TEAM, name: `dst_${uuid(0x73)}` }],
    });
    const item = await s.got();
    expect(item.differences).toMatchObject([{ file: "ndf_user", key: "run.repairs" }]);
    expect(item.refused).toEqual([
      { file: "ndf_user", index: 0, reason: "machine_value", key: null },
      { file: "account", index: 0, reason: "unknown_key", key: null },
      { file: "teams", index: 0, reason: "machine_value", key: null },
      { file: "ndf_user", index: 1, reason: "ndf_setting_not_allowed", key: "example.pc_only" },
    ]);
    for (const hidden of [MCH, "acme-pc", "dst_"]) expect(JSON.stringify(item)).not.toContain(hidden);
  });

  it("知らないキー・形の合わない値・秘密の形の文字を含む項目・同じものの 2 つ目は、差分に出ずに理由が返る", async () => {
    const s = await setup({
      ndf_user: [
        { key: "example.unknown", value: "1" },
        { key: "run.repairs", value: '"many"' },
        { key: "notify.slack_mention", value: JSON.stringify(TOKEN) },
        { key: "notify.slack_channel", value: '"dev"', extra: true },
      ],
      account: [{ key: "language", value: 1 }, { key: "color_theme", value: "monokai" }, { key: "color_theme", value: "standard" }],
    });
    const item = await s.got();
    expect(item.differences).toMatchObject([{ file: "account", index: 1 }]);
    expect(item.refused).toEqual([
      { file: "ndf_user", index: 2, reason: "secret_like", key: null },
      { file: "ndf_user", index: 3, reason: "unknown_key", key: null },
      { file: "account", index: 0, reason: "shape_invalid", key: null },
      { file: "ndf_user", index: 0, reason: "ndf_setting_not_allowed", key: "example.unknown" },
      { file: "ndf_user", index: 1, reason: "ndf_setting_invalid", key: "run.repairs" },
      { file: "account", index: 2, reason: "duplicated", key: null },
    ]);
  });

  it("定義を届けた PC が無ければ、今と違う ndf設定は確かめられないと返す", async () => {
    const s = await setup({ ndf_user: [{ key: "run.repairs", value: "4" }] }, { isRead: false });
    expect(await s.got()).toMatchObject({ differences: [], refused: [{ file: "ndf_user", index: 0, reason: "ndf_setting_not_read", key: "run.repairs" }] });
  });

  it("外側の形の違うファイルは全体を受けず、ほかのファイルは読む", async () => {
    const s = await setup({ teams: "{", projects: JSON.stringify({ ...BY, items: [], token: TOKEN }), account: [{ key: "language", value: "en" }] });
    const item = await s.got();
    expect(item.files).toContainEqual({ file: "teams", state: "refused", reason: "not_json" });
    expect(item.files).toContainEqual({ file: "projects", state: "refused", reason: "unknown_key" });
    expect(item.differences).toHaveLength(1);
  });
});

describe("守り", () => {
  it("秘密の値は、控えにあってもこのサーバーの設定にあっても、応答・ログ・操作の記録に出ない", async () => {
    const mine = `${"ghp_"}${"y".repeat(36)}`;
    const s = await setup({
      ndf_user: [{ key: "notify.slack_mention", value: '"dev"' }, { key: "notify.slack_channel", value: JSON.stringify(TOKEN) }],
      teams: [{ team_id: TEAM, name: "acme-new" }],
      secrets: [{ holder: "user", name: "NPM_TOKEN", kind: "env", delivery: "ask", project_ids: [], value: "example-secret-value" }],
    });
    s.settings([{ key: "notify.slack_mention", value: JSON.stringify(mine) }]);
    s.table.seed("teams", writeRow(teamCodec, { ...base, team_id: TEAM, name: `acme ${mine}`, plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }));
    const item = await s.got();
    // 今の値があることだけを示す
    expect(item.differences).toEqual([
      { file: "ndf_user", index: 0, key: "notify.slack_mention", current: null, current_withheld: true, backup: '"dev"' },
      { file: "teams", index: 0, current: null, current_withheld: true, backup: { team_id: TEAM, name: "acme-new" } },
    ]);
    const audits = JSON.stringify(s.table.rows("audit"));
    // 本人の読むだけの要求は、行そのものを残さない
    expect(audits).toBe("[]");
    for (const out of [JSON.stringify(item), s.lines.join("\n"), audits]) for (const hidden of [TOKEN, mine, "example-secret-value"]) expect(out).not.toContain(hidden);
  });

  it.each(["PUBLIC", "INTERNAL"])("ndf-home が %s なら、控えを読まずに断る（I38）", async (visibility) => {
    const s = await setup({ account: [{ key: "language", value: "en" }] }, { visibility });
    expect(await s.get()).toEqual(refusal(409, "repository_not_private"));
    expect(s.asked).toEqual(["visibility"]);
  });

  it("本人の ndf-home でないプロジェクト・ほかの人・委任には、無いときと同じに断る", async () => {
    const s = await setup({});
    for (const [me, at] of [[human(OWNER), PRJ], [human(MEMBER), HOME], [human(OUTSIDER), HOME], [delegation(OWNER), HOME]] as const) expect(await s.get(me, at)).toEqual(refusal(404, "not_found"));
    expect(s.asked).toEqual([]);
  });
});
