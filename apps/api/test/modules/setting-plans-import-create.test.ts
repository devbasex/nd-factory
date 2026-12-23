import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type NdfSettingDefinition, ndfUserSettingsCodec } from "@nd-factory/contracts/rows/local";
import { destinationCodec, type DestinationRow } from "@nd-factory/contracts/rows/notices";
import { githubInstallationCodec, repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { secretCodec } from "@nd-factory/contracts/rows/secrets";
import { teamCodec } from "@nd-factory/contracts/rows/teams";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { SETTINGS_BACKUP_PATHS, type SettingsBackupFile } from "@nd-factory/contracts/settings-backup";
import { describe, expect, it } from "vitest";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { buildSettingsBackup } from "../../src/modules/projects/settings-backup.ts";
import { type BackupFiles, BY, COMMIT, fakeBackupGithub } from "./settings-backup-github.ts";
import { delegation, human, id, INC, MCH, MEMBER, OTHER_TEAM, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// setting_plans.import。控えとの差分から選んだ項目を取り込みの案にし、本人の確定まで通す
// （docs/nd-factory/detail/settings-backup.md の「差分から案を作る」、I43・P2。#2165）。偽の表と偽の GitHub の上で動かす

const ME = human(OWNER);
const AT = "2026-12-01T00:00:00.000Z";
const HOME = id("prj", 0x30);
const [THERE_TEAM, THERE_PRJ] = [id("team", 0x901), id("prj", 0x901)];
const DST = `dst_${uuid(0x70)}`;
const TOKEN = `${"ghp_"}${"x".repeat(36)}`;
const base = { schema_version: 1, version: 1, incarnation: INC } as const;
const IMPORT = OPERATIONS.find(({ name }) => name === "setting_plans.import")!;

const definition = (key: string, scopes: NdfSettingDefinition["scopes"], type: "integer" | "string"): NdfSettingDefinition => ({ key, description: "", description_en: null, unit: null, class: "normal", scopes, pending: false, settable: true, rule: { type } });
const DEFINITIONS = [definition("run.repairs", ["user"], "integer"), definition("notify.slack_mention", ["user"], "string"), definition("notify.slack_channel", ["user"], "string"), definition("example.pc_only", ["pc"], "string")];

type Ref = { readonly file: SettingsBackupFile; readonly index: number };
type Planned = { change: Record<string, unknown> & { kind: string }; before: object; state: string };

async function server(files: BackupFiles | null, { isOn = true, visibility = "PRIVATE" } = {}) {
  const logs: string[] = [];
  const held = { files };
  const w = world({ github: fakeBackupGithub(() => held.files, { visibility, allowed: ["acme/new-site", "acme/extra", "acme/shared"] }), logSink: (line) => logs.push(line), notices: { send: async () => "sent", secrets: {} as never } });
  w.project(HOME, TEAM, { name: "ndf-home" });
  w.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: id("repo", 0x30), project_id: HOME, github_repo: "acme/ndf-home", installation_id: 1001, primary: true, added_at: AT }));
  w.table.seed("projects", writeRow(githubInstallationCodec, { ...base, team_id: TEAM, user_id: OWNER, installation_id: 1001, repository_ids: [1, 2, 3], linked_at: AT }));
  w.table.seed("users", writeRow(userCodec, { ...base, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: AT, work_project_id: HOME }));
  if (isOn) w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name: "settings_backup", on: true, updated_at: AT }));
  await ndfSettingReportsCreate(w.db, { machine_id: MCH, places: [] }, { reading: { place: "pc", ndf_version: "12.7.0", definitions_digest: "a".repeat(64), problem: null, values: [], unknown: [], read_at: AT }, definitions: DEFINITIONS }, w.now.ms);
  const destination = (destination_id: string, kind: DestinationRow["kind"]) => w.table.seed("notices", writeRow(destinationCodec, { ...base, destination_id, user_id: OWNER, kind, secret_name: "acme/notify/x", fingerprint: "a".repeat(64), last4: "abcd", state: "active", created_at: AT } as DestinationRow));
  const importItems = async (items: readonly Ref[], { me = ME, commit = COMMIT } = {}) => {
    const result = await w.call(me, "setting_plans.import", { commit, items });
    if (result.ok) expect((IMPORT.result as { safeParse: (value: unknown) => { error?: unknown } }).safeParse(result).error).toBeUndefined();
    return result;
  };
  const plans = async () => (await w.read(ME, "setting_plans.list", {})).items as unknown as { plan_id: string; changes: Planned[] }[];
  const changes = async () => (await plans())[0]?.changes.map(({ change }) => change);
  const apply = (plan_id: unknown, index: number, change: object) => w.call(ME, "setting_plans.apply", { plan_id, index, change });
  const settings = () => JSON.stringify((["teams", "projects", "users", "notices"] as const).map((table) => w.table.rows(table)));
  const userValues = async () => (await w.read(ME, "ndf_setting_changes.get", { machine_id: MCH })).item["user_values"];
  return { ...w, logs, held, destination, importItems, plans, changes, apply, settings, userValues };
}

const at = (file: SettingsBackupFile, ...indexes: number[]): Ref[] => indexes.map((index) => ({ file, index }));
const project = (over: object = {}) => ({ project_id: THERE_PRJ, team_id: THERE_TEAM, name: "acme-web", repositories: [{ github_repo: "acme/web", primary: true }, { github_repo: "acme/api", primary: false }, { github_repo: "acme/docs", primary: false }], ...over });
const HERE = [{ team_id: THERE_TEAM, name: "acme" }];

describe("別のサーバーの設定を引き継ぐ", () => {
  it("別のサーバーが書いた控えの差分から選び、本人が確定した項目だけが変わる。シークレットは登録し直すものとして返り、値は入らない", async () => {
    // サーバー A の設定から、本物の部品で控えを組む
    const a = await server(null);
    a.table.seed("users", writeRow(userCodec, { ...base, user_id: OWNER, login_count: 1, display_name: "acme-dev", language: "en", conversation_language: "en", time_zone: "Asia/Tokyo", created_at: AT, work_project_id: HOME }));
    a.table.seed("local", writeRow(ndfUserSettingsCodec, { ...base, user_id: OWNER, values: [{ key: "notify.slack_channel", value: '"dev"' }, { key: "run.repairs", value: "4" }], updated_at: AT }));
    a.table.seed("secrets", writeRow(secretCodec, { ...base, secret_id: `sec_${uuid(0x701)}`, holder_id: OWNER, name: "NPM_TOKEN", kind: "env", delivery: "ask", has_value: true, updated_by: OWNER, updated_at: AT }));
    const site = id("prj", 0x31);
    a.project(site, TEAM, { name: "新しいサイト" });
    a.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: id("repo", 0x31), project_id: site, github_repo: "acme/new-site", installation_id: 1001, primary: true, added_at: AT }));
    const written = await buildSettingsBackup(a.db, OWNER, BY);
    expect(written.skipped).toEqual([]);
    const fileAt = Object.fromEntries(Object.entries(SETTINGS_BACKUP_PATHS).map(([file, path]) => [path, file]));

    const b = await server(Object.fromEntries(written.files.map(({ path, text }) => [fileAt[path], text])));
    const { item: diff } = await b.read(ME, "settings_backups.get", { project_id: HOME });
    const all = [...(diff["differences"] as Ref[]), ...(diff["secrets"] as object[]).map((secret) => ({ ...secret, file: "secrets" }) as Ref)].map(({ file, index }) => ({ file, index }));
    const before = [b.settings(), await b.userValues()];
    const { item } = await b.importItems(all, { commit: diff["commit"] as string });
    expect(item).toMatchObject({ refused: [], secrets: [{ name: "NPM_TOKEN", registered: false }] });
    // 案を作っただけでは、何も変わらない
    expect([b.settings(), await b.userValues()]).toEqual(before);

    const [plan] = await b.plans();
    expect(plan!.plan_id).toBe(item["plan_id"]);
    const indexOf = (match: object) => plan!.changes.findIndex(({ change }) => Object.entries(match).every(([key, value]) => change[key] === value));
    const [account, repairs, channel, create] = [{ kind: "account" }, { key: "run.repairs" }, { key: "notify.slack_channel" }, { kind: "project_create" }].map(indexOf) as [number, number, number, number];
    expect(plan!.changes).toHaveLength(4);
    const changeAt = (index: number) => plan!.changes[index]!.change;
    expect(changeAt(account)).toEqual({ kind: "account", locale: "en", conversation_language: "en", time_zone: "Asia/Tokyo" });
    // 作るプロジェクトのチームは案に無く、本人が選ぶまで作れない（P2）
    expect(changeAt(create)).toEqual({ kind: "project_create", name: "新しいサイト", primary_repository: "acme/new-site" });
    expect(await b.apply(plan!.plan_id, create, changeAt(create))).toEqual(refusal(409, "state_mismatch"));
    expect(await b.apply(plan!.plan_id, create, { ...changeAt(create), team_id: TEAM })).toMatchObject({ ok: true });
    for (const index of [account, repairs]) expect(await b.apply(plan!.plan_id, index, changeAt(index))).toMatchObject({ ok: true });

    expect(b.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" })).toMatchObject({ language: "en", conversation_language: "en", time_zone: "Asia/Tokyo" });
    // 確定しなかった notify.slack_channel は変わらない
    expect((await b.plans())[0]!.changes[channel]).toMatchObject({ state: "open" });
    expect(await b.userValues()).toEqual([{ key: "run.repairs", value: "4" }]);
    expect((await b.read(ME, "projects.list", {})).items).toEqual(expect.arrayContaining([expect.objectContaining({ name: "新しいサイト" })]));
    expect(b.table.rows("secrets")).toEqual([]);
  });

  it("選ばなかった項目は、案に入らない", async () => {
    const s = await server({ ndf_user: [{ key: "run.repairs", value: "4" }, { key: "notify.slack_channel", value: '"dev"' }] });
    await s.importItems(at("ndf_user", 1));
    expect(await s.changes()).toEqual([{ kind: "ndf_user_setting", key: "notify.slack_channel", value: '"dev"' }]);
  });

  it("今あるチームとプロジェクトは、このサーバーの ID で、違う所だけを変更にする", async () => {
    const repositories = [...project().repositories, { github_repo: "acme/extra", primary: false }];
    const s = await server({ teams: [{ team_id: TEAM, name: "acme-new" }, { team_id: THERE_TEAM, name: "acme-solo", solo: true }], projects: [project({ team_id: TEAM, name: "acme-shop", repositories, shared_documents: "acme/shared" })] });
    expect((await s.importItems([...at("teams", 0, 1), ...at("projects", 0)])).item["refused"]).toEqual([]);
    expect(await s.changes()).toEqual([
      { kind: "team_rename", team_id: TEAM, name: "acme-new" },
      { kind: "solo_team_create", name: "acme-solo" },
      { kind: "project_rename", project_id: PRJ, name: "acme-shop" },
      { kind: "repository_add", project_id: PRJ, github_repo: "acme/extra" },
      { kind: "shared_document_place", project_id: PRJ, github_repo: "acme/shared" },
    ]);
  });

  it("通知の受け取り方は、同じ種類の登録済みの通知先ごとに変更にする。通知先が無い種類と、同じ種類の 2 つ目は入れない", async () => {
    const receiving = { show_details: true, digest: true, digest_hours: [8, 20] };
    const s = await server({ account: [{ key: "notification", kind: "slack", ...receiving }, { key: "notification", kind: "slack", ...receiving, digest: false }, { key: "notification", kind: "web_push", ...receiving }] });
    const second = `dst_${uuid(0x71)}`;
    s.destination(DST, "slack");
    s.destination(second, "slack");
    expect((await s.importItems(at("account", 0, 1, 2))).item["refused"]).toEqual([
      { file: "account", index: 1, change: null, reason: "duplicated" },
      { file: "account", index: 2, change: null, reason: "destination_missing" },
    ]);
    expect(await s.changes()).toEqual([DST, second].map((destination_id) => ({ kind: "notification_target", destination_id, ...receiving })));
  });
});

describe("案に入れない項目", () => {
  it("端末と PC に固有の値は、控えに混ざっていても案に入らない（I43）", async () => {
    const s = await server({
      ndf_user: [{ key: "notify.slack_channel", value: JSON.stringify(MCH) }, { key: "example.pc_only", value: '"acme-pc"' }, { key: "run.repairs", value: "4" }],
      account: [{ key: "notification", kind: "slack", show_details: true, digest: false, digest_hours: [9], destination_id: DST }],
      teams: [{ team_id: THERE_TEAM, name: SES }],
    });
    s.destination(DST, "slack");
    const { item } = await s.importItems([...at("ndf_user", 0, 1, 2), ...at("account", 0), ...at("teams", 0)]);
    expect(item["refused"]).toEqual([
      { file: "ndf_user", index: 0, change: null, reason: "machine_value" },
      { file: "ndf_user", index: 1, change: null, reason: "ndf_setting_not_allowed" },
      { file: "account", index: 0, change: null, reason: "unknown_key" },
      { file: "teams", index: 0, change: null, reason: "machine_value" },
    ]);
    expect(await s.changes()).toEqual([{ kind: "ndf_user_setting", key: "run.repairs", value: "4" }]);
    for (const hidden of [MCH, "acme-pc", SES, DST]) expect(JSON.stringify([item, await s.plans()])).not.toContain(hidden);
  });

  it("知らないキー・形の合わない値・秘密の形の文字を含む項目は、理由だけが返る。1 つも残らなければ案を書かず、前の案も消さない", async () => {
    const s = await server({ ndf_user: [{ key: "run.repairs", value: "4" }] });
    const { item: first } = await s.importItems(at("ndf_user", 0));
    s.held.files = {
      ndf_user: [{ key: "example.unknown", value: "1" }, { key: "run.repairs", value: '"many"' }, { key: "notify.slack_mention", value: JSON.stringify(TOKEN) }, { key: "notify.slack_channel", value: '"dev"', extra: true }],
      account: [{ key: "language", value: 1 }, { key: "language", value: "fr" }],
    };
    const { item } = await s.importItems([...at("ndf_user", 0, 1, 2, 3, 9), ...at("account", 0, 1)]);
    expect(item).toEqual({
      plan_id: null,
      refused: [
        { file: "ndf_user", index: 0, change: null, reason: "ndf_setting_not_allowed" },
        { file: "ndf_user", index: 1, change: null, reason: "ndf_setting_invalid" },
        { file: "ndf_user", index: 2, change: null, reason: "secret_like" },
        { file: "ndf_user", index: 3, change: null, reason: "unknown_key" },
        { file: "ndf_user", index: 9, change: null, reason: "nothing_to_change" },
        { file: "account", index: 0, change: null, reason: "shape_invalid" },
        { file: "account", index: 1, change: null, reason: "not_importable" },
      ],
      secrets: [],
    });
    expect((await s.plans()).map(({ plan_id }) => plan_id)).toEqual([first["plan_id"]]);
  });

  it("プロジェクトの、割り当ての違い・メインの違い・許していないリポジトリ・作る前の共有文書の置き場は入れず、ほかの違いは案にする", async () => {
    const swapped = [{ github_repo: "acme/web", primary: true }, { github_repo: "acme/api", primary: true }, { github_repo: "acme/closed", primary: false }];
    const s = await server({ teams: [{ team_id: THERE_TEAM, name: "acme-sales" }], projects: [project({ name: "acme-shop", repositories: swapped }), project({ project_id: id("prj", 0x902), name: "新しいサイト", repositories: [{ github_repo: "acme/new-site", primary: true }], shared_documents: "acme/shared" })] });
    expect((await s.importItems(at("projects", 0, 1))).item["refused"]).toEqual([
      { file: "projects", index: 0, change: null, reason: "not_importable" },
      { file: "projects", index: 0, change: null, reason: "team_to_confirm" },
      { file: "projects", index: 1, change: null, reason: "project_not_created" },
      { file: "projects", index: 0, change: "repository_add", reason: "repository_not_allowed" },
    ]);
    expect(await s.changes()).toEqual([
      { kind: "project_rename", project_id: PRJ, name: "acme-shop" },
      { kind: "project_create", name: "新しいサイト", primary_repository: "acme/new-site" },
    ]);
  });

  it("このサーバーにだけあるリポジトリは消さず、変わるものが無いと返す", async () => {
    const s = await server({ teams: HERE, projects: [project({ repositories: [{ github_repo: "acme/web", primary: true }] })] });
    expect((await s.importItems(at("projects", 0))).item).toMatchObject({ plan_id: null, refused: [{ file: "projects", index: 0, change: null, reason: "nothing_to_change" }] });
  });

  it("1 つの案の上限を超えた変更は、超えたと返す", async () => {
    const teams = Array.from({ length: 11 }, (_, k) => ({ team_id: id("team", 0xa00 + k), name: `acme-${k}` }));
    const s = await server({ teams });
    expect((await s.importItems(at("teams", ...teams.keys()))).item["refused"]).toEqual([{ file: "teams", index: 10, change: "team_create", reason: "too_many_changes" }]);
    expect(await s.changes()).toHaveLength(10);
  });
});

describe("守り", () => {
  it("秘密の値は、控えにあってもこのサーバーの設定にあっても、応答・案・ログ・操作の記録に出ない", async () => {
    const mine = `${"ghp_"}${"y".repeat(36)}`;
    const s = await server({
      ndf_user: [{ key: "notify.slack_mention", value: '"dev"' }, { key: "notify.slack_channel", value: JSON.stringify(TOKEN) }, { key: "run.repairs", value: "4" }],
      teams: [{ team_id: TEAM, name: "acme-new" }],
      secrets: [{ holder: "user", name: "NPM_TOKEN", kind: "env", delivery: "ask", project_ids: [], value: "example-secret-value" }, { holder: "user", name: "DB_PASSWORD", kind: "env", delivery: "ask", project_ids: [] }],
    });
    s.table.seed("local", writeRow(ndfUserSettingsCodec, { ...base, user_id: OWNER, values: [{ key: "notify.slack_mention", value: JSON.stringify(mine) }], updated_at: AT }));
    s.table.seed("teams", writeRow(teamCodec, { ...base, team_id: TEAM, name: `acme ${mine}`, plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }));
    const { item } = await s.importItems([...at("ndf_user", 0, 1, 2), ...at("teams", 0), ...at("secrets", 0, 1)]);
    expect(item).toMatchObject({
      refused: [
        { file: "ndf_user", index: 0, reason: "current_withheld" },
        { file: "ndf_user", index: 1, reason: "secret_like" },
        { file: "teams", index: 0, reason: "current_withheld" },
        { file: "secrets", index: 0, reason: "unknown_key" },
      ],
      secrets: [{ index: 1, name: "DB_PASSWORD" }],
    });
    const plans = await s.plans();
    expect(plans[0]!.changes).toHaveLength(1);
    const audits = s.table.rows("audit").filter(({ operation }) => operation === "setting_plans.import");
    expect(JSON.stringify(audits)).toContain(item["plan_id"]);
    for (const out of [item, plans, s.logs, audits]) for (const hidden of [TOKEN, mine, "example-secret-value"]) expect(JSON.stringify(out)).not.toContain(hidden);
  });

  it("呼び手が送った値は受けず、読んだコミットが先頭でなければ断る", async () => {
    const s = await server({ ndf_user: [{ key: "run.repairs", value: "4" }] });
    const sent = { file: "ndf_user", index: 0, value: "9" } as Ref;
    expect((await s.importItems([sent])).ok).toBe(false);
    expect(await s.importItems(at("ndf_user", 0), { commit: "c".repeat(40) })).toEqual(refusal(409, "state_mismatch"));
    expect(await s.plans()).toEqual([]);
  });

  it("トグルが Off の間・ndf-home が private でないとき・ndf-home の無い人・委任は断り、案を書かない", async () => {
    const files = { ndf_user: [{ key: "run.repairs", value: "4" }] };
    const items = at("ndf_user", 0);
    const off = await server(files, { isOn: false });
    expect(await off.importItems(items)).toEqual(refusal(404, "feature_disabled"));
    const open = await server(files, { visibility: "PUBLIC" });
    expect(await open.importItems(items)).toEqual(refusal(409, "repository_not_private"));
    const s = await server(files);
    expect(await s.importItems(items, { me: human(MEMBER) })).toEqual(refusal(404, "not_found"));
    expect(await s.importItems(items, { me: delegation(OWNER) })).toMatchObject({ status: 403, reason: "human_only" });
    for (const w of [off, open, s]) expect(JSON.stringify(w.table.rows("local"))).not.toContain("SETTING_PLAN#");
  });

  it("本人が持ち主でないチームのプロジェクトは、同じリポジトリでも変更の対象にしない", async () => {
    const s = await server({ projects: [project({ repositories: [{ github_repo: "acme/hidden", primary: true }] })] });
    const hidden = id("prj", 0x903);
    s.project(hidden, OTHER_TEAM);
    s.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: id("repo", 0x903), project_id: hidden, github_repo: "acme/hidden", installation_id: 1001, primary: true, added_at: AT }));
    const { item } = await s.importItems(at("projects", 0));
    expect(await s.changes()).toEqual([{ kind: "project_create", name: "acme-web", primary_repository: "acme/hidden" }]);
    expect(JSON.stringify([item, await s.plans()])).not.toContain(hidden);
  });
});
