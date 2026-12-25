import type { NdfSettingDefinition } from "@nd-factory/contracts/rows/local";
import { settingsBackupCodec, settingsBackupKey, type SettingsBackupRow } from "@nd-factory/contracts/rows/local/settings-backups";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { SETTINGS_BACKUP_PATHS, type SettingsBackupFile } from "@nd-factory/contracts/settings-backup";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import { describe, expect, it } from "vitest";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { planWrites } from "../../src/modules/local/setting-plans.ts";
import { settingsBackupGet, settingsBackupUpdate, settingsBackupWanted } from "../../src/modules/local/settings-backups.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { delegation, human, id, INC, MCH, MEMBER, mission, OWNER, PRJ, refusal, TEAM, uuid, world } from "./world.ts";

// ほかで変わって止めた控えを、取り込むか上書きするかを本人が選ぶ（docs/nd-factory/detail/settings-backup.md の「止めた控えの選び方」、I38・I43。#2140）。
// 控えのコミットの比べ方とマージは、apps/nd-runtime/test/settings-backup-git.test.ts が本物の git で確かめる

const AT = "2026-12-01T00:00:00.000Z";
const HOME = id("prj", 0x30);
const ME = human(OWNER);
const BY = { server_id: "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b", written_at: AT };
const [WROTE, SEEN, LATER] = ["a", "b", "c"].map((c) => c.repeat(40)) as [string, string, string];
const TOKEN = `${"ghp_"}${"x".repeat(36)}`;
const MISMATCH = refusal(409, "state_mismatch");
const base = { schema_version: 1, version: 1, incarnation: INC } as const;
const REPAIRS: NdfSettingDefinition = { key: "run.repairs", description: "", description_en: null, unit: null, class: "normal", scopes: ["user"], pending: false, settable: true, rule: { type: "integer" } };

type Choice = "complete_import" | "overwrite";
type Files = Partial<Record<SettingsBackupFile, readonly unknown[] | string>>;

async function setup(files: Files = { ndf_user: [{ key: "run.repairs", value: "4" }] }, { state = "stopped" as SettingsBackupRow["state"], visibility = "PRIVATE" } = {}) {
  const home = { commit: SEEN, files, visibility };
  const blob = (given: Files[SettingsBackupFile]) => (given === undefined ? null : { object: { oid: "d".repeat(40), byteSize: 1, isBinary: false, isTruncated: false, text: typeof given === "string" ? given : JSON.stringify({ ...BY, items: given }) } });
  const github = {
    installation: async () => null,
    contents: async () => ({
      query: async (selection: string) =>
        selection === "visibility" ? { visibility: home.visibility } : { home: { target: { oid: home.commit, ...Object.fromEntries((Object.keys(SETTINGS_BACKUP_PATHS) as SettingsBackupFile[]).map((file) => [file, blob(home.files[file])])) } } },
    }),
  } as unknown as GithubApp;
  const lines: string[] = [];
  const w = world({ github, logSink: (line) => lines.push(line) });
  w.project(HOME, TEAM);
  w.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: id("repo", 0x30), project_id: HOME, github_repo: "acme/ndf-home", installation_id: 1001, primary: true, added_at: AT }));
  w.table.seed("users", writeRow(userCodec, { ...base, user_id: OWNER, login_count: 1, display_name: "acme-dev", language: "ja", created_at: AT, work_project_id: HOME }));
  await ndfSettingReportsCreate(w.db, { machine_id: MCH, places: [] }, { reading: { place: "pc", ndf_version: "12.7.0", definitions_digest: "a".repeat(64), problem: null, values: [], unknown: [], read_at: AT }, definitions: [REPAIRS] }, w.now.ms);
  w.table.seed("local", writeRow(settingsBackupCodec, { ...base, user_id: OWNER, project_id: HOME, server_id: uuid(0x55), state, digest: "e".repeat(64), commit: WROTE, pull_number: 8, checked_at: AT, handed: null, updated_at: AT }));
  const row = () => w.table.row("local", settingsBackupKey({ user_id: OWNER })) as unknown as SettingsBackupRow;
  const choose = (choice: Choice, commit = SEEN, me: Parameters<typeof w.read>[0] = ME, project_id: string = HOME) => w.read(me, `settings_backups.${choice}`, { project_id, commit });
  const machine = { machine_id: MCH, user_id: OWNER };
  // nd ランタイムへの指示と、渡す中身。書かせなければ null
  const handed = async () => ((await settingsBackupWanted(w.db, machine, w.now.ms)) ? (await settingsBackupGet(github, w.db, machine, w.now.ms)).backup : null);
  const report = (digest: string, outcome: Parameters<typeof settingsBackupUpdate>[2]["outcome"]) => settingsBackupUpdate(w.db, machine, { digest, outcome }, w.now.ms);
  return { ...w, home, lines, row, choose, handed, report };
}

describe("止めた控えを選ぶ", () => {
  it("本人が選ぶまで、どちらも書かない。上書きを選べば、本人が見たコミットを添えてこのサーバーの控えを渡す", async () => {
    const s = await setup();
    expect(await s.handed()).toBeNull();
    expect(await s.choose("overwrite")).toMatchObject({ ok: true, item: { project_id: HOME } });
    expect(s.row()).toMatchObject({ state: "pending", commit: SEEN, pull_number: 8 });
    const backup = await s.handed();
    expect(backup?.commit).toBe(SEEN);
    expect(await s.report(backup!.digest, { state: "written", commit: LATER, pull_number: 8 })).toBe("recorded");
    expect(s.row()).toMatchObject({ state: "written", commit: LATER });
  });

  it("ミッションの証明でも、本人と同じに選べる", async () => {
    const s = await setup();
    expect(await s.choose("overwrite", SEEN, mission(OWNER))).toMatchObject({ ok: true });
    expect(s.row()).toMatchObject({ state: "pending" });
    const imported = await setup({ ndf_user: [] });
    expect(await imported.choose("complete_import", SEEN, mission(OWNER))).toMatchObject({ ok: true });
    expect(imported.row()).toMatchObject({ state: "pending" });
  });

  it("選んだ後に控えがまた変わって nd ランタイムが止めれば、もう一度選ぶまで書かせない", async () => {
    const s = await setup();
    await s.choose("overwrite");
    await s.report((await s.handed())!.digest, { state: "stopped", pull_number: 8 });
    s.home.commit = LATER;
    s.now.ms += 3_600_000;
    expect(await s.handed()).toBeNull();
    expect(await s.choose("overwrite", SEEN)).toEqual(MISMATCH);
    expect(await s.choose("overwrite", LATER)).toMatchObject({ ok: true });
    expect((await s.handed())?.commit).toBe(LATER);
  });

  it("取り込みを終えるのは、取り込みの案を確定して、控えに残りが無くなった後だけ", async () => {
    const s = await setup();
    expect(await s.choose("complete_import")).toEqual(refusal(409, "settings_backup_not_imported"));
    expect(s.row()).toMatchObject({ state: "stopped", commit: WROTE });
    const change = { kind: "ndf_user_setting", key: "run.repairs", value: "4" } as const;
    const clock = { iso: () => new Date(s.now.ms).toISOString(), epochMs: () => s.now.ms } as Parameters<typeof planWrites>[1];
    const { planId, writes } = await planWrites(s.db, clock, { user_id: OWNER, direct: false, changes: [{ change, before: { value: null }, names: { team: null, project: null, machine: null }, state: "open" }] });
    expect((await writeAtomically(s.db, writes)).ok).toBe(true);
    expect(await s.call(ME, "setting_plans.apply", { plan_id: planId, index: 0, change })).toMatchObject({ ok: true });
    // 確定しただけでは、控えを書かせない
    expect(await s.handed()).toBeNull();
    expect(await s.choose("complete_import")).toMatchObject({ ok: true });
    const backup = await s.handed();
    expect(backup?.commit).toBe(SEEN);
    expect(backup?.files.find(({ path }) => path === SETTINGS_BACKUP_PATHS.ndf_user)?.text).toContain('"4"');
  });

  it.each<[string, Files]>([
    ["登録し直していないシークレット", { secrets: [{ holder: "user", name: "NPM_TOKEN", kind: "env", delivery: "ask", project_ids: [] }] }],
    ["取り込めない項目", { account: [{ key: "language", value: 1 }] }],
    ["全体を受けないファイル", { teams: "{" }],
  ])("%s が控えに残っていれば、取り込みを終えたことにしない。上書きは選べる", async (_, files) => {
    const s = await setup(files);
    expect(await s.choose("complete_import")).toEqual(refusal(409, "settings_backup_not_imported"));
    expect(await s.choose("overwrite")).toMatchObject({ ok: true });
  });
});

describe("断る条件", () => {
  const CHOICES = ["complete_import", "overwrite"] as const;

  it.each(CHOICES)("%s は、本人が見た後に控えが進んでいれば断り、止めたままにする", async (choice) => {
    const s = await setup({});
    s.home.commit = LATER;
    expect(await s.choose(choice)).toEqual(MISMATCH);
    expect(s.row()).toMatchObject({ state: "stopped", commit: WROTE });
  });

  it.each(CHOICES)("%s は、止めた控えでなければ断る", async (choice) => {
    for (const state of ["pending", "written"] as const) expect(await (await setup({}, { state })).choose(choice)).toEqual(MISMATCH);
  });

  it.each(CHOICES)("%s は、private と確かめられなければ断る（I38）", async (choice) => {
    const s = await setup({}, { visibility: "INTERNAL" });
    expect(await s.choose(choice)).toEqual(refusal(409, "repository_not_private"));
    expect(s.row().state).toBe("stopped");
  });

  it.each(CHOICES)("%s は、本人のログインで、本人の ndf-home にだけ通る", async (choice) => {
    const s = await setup({});
    expect(await s.choose(choice, SEEN, human(MEMBER))).toEqual(refusal(404, "not_found"));
    expect(await s.choose(choice, SEEN, ME, PRJ)).toEqual(refusal(404, "not_found"));
    expect(await s.choose(choice, SEEN, delegation(OWNER))).toMatchObject({ kind: "problem", status: 403 });
    expect(s.row().state).toBe("stopped");
  });
});

it("秘密の値と控えの中身を、応答・ログ・操作の記録に出さない（I43）", async () => {
  const s = await setup({ ndf_user: [{ key: "run.repairs", value: "31415" }, { key: "notify.slack_channel", value: JSON.stringify(TOKEN) }], secrets: [{ holder: "user", name: "NPM_TOKEN", kind: "env", delivery: "ask", project_ids: [], value: "example-secret-value" }] });
  const responses = JSON.stringify([await s.choose("complete_import"), await s.choose("overwrite")]);
  const audits = JSON.stringify(s.table.rows("audit"));
  for (const operation of ["settings_backups.complete_import", "settings_backups.overwrite"]) expect(audits).toContain(operation);
  for (const text of [responses, audits, s.lines.join("\n")]) for (const hidden of [TOKEN, "example-secret-value", "31415", "NPM_TOKEN"]) expect(text).not.toContain(hidden);
});
