import { writeRow } from "@nd-factory/contracts/row-codec";
import { accountGroupsCodec } from "@nd-factory/contracts/rows/account-groups";
import { type NdfUserSettingsRow, ndfUserSettingsCodec } from "@nd-factory/contracts/rows/local";
import { destinationCodec } from "@nd-factory/contracts/rows/notices";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { type SecretRow, secretValueCodec, secretWriterOf } from "@nd-factory/contracts/rows/secrets";
import { teamCodec } from "@nd-factory/contracts/rows/teams";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { readSettingsBackup, SETTINGS_BACKUP_PATHS, type SettingsBackupFile } from "@nd-factory/contracts/settings-backup";
import { describe, expect, it } from "vitest";
import { buildSettingsBackup } from "../../src/modules/projects/settings-backup.ts";
import { id, INC, MCH, MEMBER, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, TEAM, uuid, world } from "./world.ts";

// 設定の控えの中身を DB から組む（docs/nd-factory/detail/settings-backup.md の「ndf-home の控えと引継ぎ」、I43。#1599）

const AT = "2026-12-20T00:00:00.000Z";
const BY = { server_id: "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b", written_at: "2026-12-23T00:00:00.000Z" };
const base = { schema_version: 1, version: 1, incarnation: INC } as const;
const TOKEN = `${"ghp_"}${"x".repeat(36)}`;

function setup() {
  const w = world();
  const { table } = w;
  let n = 0x700;
  const settings = (values: NdfUserSettingsRow["values"]) => table.seed("local", writeRow(ndfUserSettingsCodec, { ...base, user_id: OWNER, values, updated_at: AT }));
  const secret = (holder_id: string, name: string, over: Partial<SecretRow> = {}) => {
    const secret_id = `sec_${uuid((n += 1))}`;
    const row = { ...base, secret_id, holder_id, name, kind: "env", delivery: "ask", has_value: true, updated_by: MEMBER, updated_at: AT, ...over } as unknown as SecretRow;
    table.seed("secrets", writeRow(secretWriterOf(row), row));
    table.seed("secrets", writeRow(secretValueCodec, { ...base, schema_version: 2, secret_id, holder_id, ciphertext: new TextEncoder().encode("example-ciphertext") }));
  };
  const destination = (kind: "web_push" | "slack", over: object = {}) =>
    table.seed("notices", writeRow(destinationCodec, { ...base, destination_id: `dst_${uuid((n += 1))}`, user_id: OWNER, kind, secret_name: "acme/notify/example", fingerprint: "b".repeat(64), last4: "zz9z", state: "active", created_at: AT, ...over }));
  const team = (over: object) => table.seed("teams", writeRow(teamCodec, { ...base, team_id: TEAM, name: "acme", plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT, ...over }));
  const build = async () => {
    const built = await buildSettingsBackup(w.db, OWNER, BY);
    const read = <F extends SettingsBackupFile>(file: F) => {
      const found = readSettingsBackup(file, built.files.find((f) => f.path === SETTINGS_BACKUP_PATHS[file])!.text);
      if (!found.ok) throw new Error(found.reason);
      expect(found).toMatchObject({ ...BY, refused: [] });
      return found.items;
    };
    return { ...built, read, all: built.files.map((f) => f.text).join("\n") };
  };
  return { ...w, settings, secret, destination, team, build };
}

describe("控えの中身", () => {
  it("ユーザーのスコープの ndf設定と、選んだアカウントの設定を書く。通知は種類と受け取り方だけで、同じものは 1 つにする", async () => {
    const w = setup();
    w.settings([{ key: "run.repairs", value: "3" }, { key: "beginner.stage", value: '"done"' }]);
    w.table.seed("users", writeRow(userCodec, { ...base, user_id: OWNER, login_count: 1, display_name: "acme-dev", language: "ja", time_zone: "Asia/Tokyo", color_theme: "monokai", created_at: AT }));
    w.destination("web_push");
    w.destination("web_push");
    w.destination("slack", { show_details: true, digest: true, digest_hours: [8] });
    const { read, skipped, files } = await w.build();
    expect(files.map((f) => f.path)).toEqual(Object.values(SETTINGS_BACKUP_PATHS));
    expect(skipped).toEqual([]);
    expect(read("ndf_user")).toEqual([{ key: "beginner.stage", value: '"done"' }, { key: "run.repairs", value: "3" }]);
    expect(read("account")).toEqual([
      { key: "language", value: "ja" },
      { key: "time_zone", value: "Asia/Tokyo" },
      { key: "color_theme", value: "monokai" },
      { key: "notification", kind: "slack", show_details: true, digest: true, digest_hours: [8] },
      { key: "notification", kind: "web_push", show_details: false, digest: false, digest_hours: [9, 13, 17] },
    ]);
  });

  it("本人が持ち主のチームとそのプロジェクトだけを書く。メンバーとして入っているチームのものは書かない", async () => {
    const w = setup();
    w.seat(OTHER_TEAM, OWNER, "member");
    w.project(PRJ, TEAM, { shared_documents: { github_repo: "acme/shared", installation_id: 1001 } });
    w.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: id("repo", 1), project_id: PRJ, github_repo: "acme/Web", installation_id: 1001, primary: true, added_at: AT, github_id: 2001 }));
    const { read, all } = await w.build();
    expect(read("teams")).toEqual([{ team_id: TEAM, name: "acme" }]);
    expect(read("projects")).toEqual([
      {
        project_id: PRJ,
        team_id: TEAM,
        name: "acme-web",
        repositories: [{ github_repo: "acme/api", primary: false }, { github_repo: "acme/docs", primary: false }, { github_id: 2001, github_repo: "acme/Web", primary: true }],
        shared_documents: "acme/shared",
      },
    ]);
    expect(all).not.toContain(OTHER_TEAM);
    expect(all).not.toContain(OTHER_PRJ);
  });

  it("シークレットは名前・置き場・渡し方だけを書く。前のチームが登録したものと、控えに無いプロジェクトへの渡し先は書かない", async () => {
    const w = setup();
    w.seat(OTHER_TEAM, OWNER, "member");
    w.secret(OWNER, "NPM_TOKEN", { delivery: "always", description: "本人の説明", project_ids: [PRJ, OTHER_PRJ] });
    w.secret(TEAM, "KUBECONFIG", { kind: "file", project_ids: [PRJ] });
    w.secret(PRJ, "DB_PASSWORD", { team_id: TEAM });
    w.secret(PRJ, "BEFORE_MOVE", { team_id: OTHER_TEAM });
    w.secret(OTHER_TEAM, "OTHER_TEAM_KEY", { project_ids: [] });
    const { read, all } = await w.build();
    expect(read("secrets")).toEqual([
      { holder: "user", name: "NPM_TOKEN", kind: "env", delivery: "always", project_ids: [PRJ] },
      { holder: "team", team_id: TEAM, name: "KUBECONFIG", kind: "file", delivery: "ask", project_ids: [PRJ] },
      { holder: "project", project_id: PRJ, name: "DB_PASSWORD", kind: "env", delivery: "ask" },
    ]);
    expect(all).not.toContain("本人の説明");
  });

  it("同じ名前の本人のシークレットは、アカウントグループの ID か any を付けて全部書く。初めのものには付けず、グループの名前は書かない", async () => {
    const w = setup();
    const group = `acg_${uuid(1)}`;
    w.table.seed("users", writeRow(accountGroupsCodec, { ...base, user_id: OWNER, default_name: "acme-first", groups: [{ group_id: group, name: "acme-client" }] }));
    w.secret(OWNER, "NPM_TOKEN", { project_ids: [], account_group: "any" });
    w.secret(OWNER, "NPM_TOKEN", { project_ids: [], account_group: group });
    w.secret(OWNER, "NPM_TOKEN", { project_ids: [] });
    const { read, all } = await w.build();
    const item = { holder: "user", name: "NPM_TOKEN", kind: "env", delivery: "ask", project_ids: [] };
    expect(read("secrets")).toEqual([item, { ...item, account_group: group }, { ...item, account_group: "any" }]);
    expect(all).not.toMatch(/acme-first|acme-client/);
  });
});

describe("控えに入れないもの（I43）", () => {
  it("秘密の値・PC と通知先に固有の値・ほかの人・サーバーと AWS の値は、DB にあってもファイルに出ない", async () => {
    const w = setup();
    w.secret(PRJ, "DB_PASSWORD", { team_id: TEAM });
    w.destination("slack");
    w.project(PRJ, TEAM, { cloud_federation: { aws: { role_arn: "arn:aws:iam::123456789012:role/acme-deploy", delivery: "always" } } });
    const { all, skipped } = await w.build();
    expect(skipped).toEqual([]);
    for (const text of ["example-ciphertext", MCH, "acme-pc", "dst_", "zz9z", "b".repeat(64), "acme/notify", OWNER, MEMBER, "acme-dev", "arn:aws", "123456789012", "installation_id"]) expect(all).not.toContain(text);
  });

  it("入れてはいけない文字を含む項目だけを外し、値を含まない理由を返す", async () => {
    const w = setup();
    w.settings([
      { key: "run.repairs", value: "3" },
      { key: "notify.slack_mention", value: JSON.stringify(TOKEN) },
      { key: "notify.slack_channel", value: JSON.stringify(MCH) },
      { key: "organizer.commands", value: JSON.stringify({ open: "https://nd.example.com" }) },
    ]);
    w.team({ name: "ops@example.com" });
    const { all, read, skipped } = await w.build();
    expect(read("ndf_user")).toEqual([{ key: "run.repairs", value: "3" }]);
    expect(skipped).toEqual([
      { file: "ndf_user", reason: "machine_value" },
      { file: "ndf_user", reason: "secret_like" },
      { file: "ndf_user", reason: "server_value" },
      { file: "teams", reason: "email" },
    ]);
    for (const text of [TOKEN, MCH, "nd.example.com", "ops@example.com"]) expect(all).not.toContain(text);
  });
});
