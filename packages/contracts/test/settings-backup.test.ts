import { describe, expect, it } from "vitest";
import { readSettingsBackup, type SettingsBackupFile, type SettingsBackupItem, writeSettingsBackup } from "../src/settings-backup.ts";
import { id } from "./fixtures/rows.ts";

// 設定の控えのファイルの形と検査（docs/nd-factory/detail/settings-backup.md の「ndf-home の控えと引継ぎ」、I43。#1599）

const BY = { server_id: "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b", written_at: "2026-12-23T00:00:00.000Z" };
const [TEAM, PRJ] = [id("team", 1), id("prj", 1)];
// 作り物の値。検査の道具に本物の秘密と見られないよう、頭と中身を分けて組む
const TOKEN = `${"ghp_"}${"x".repeat(36)}`;

const ITEMS: { [F in SettingsBackupFile]: SettingsBackupItem<F>[] } = {
  ndf_user: [{ key: "run.repairs", value: "3" }, { key: "organizer.commands", value: '{"review":["npm","test"]}' }],
  account: [
    { key: "language", value: "ja" },
    { key: "conversation_language", value: "en" },
    { key: "time_zone", value: "Asia/Tokyo" },
    { key: "color_theme", value: "monokai" },
    { key: "notification", kind: "slack", show_details: true, digest: true, digest_hours: [9] },
  ],
  teams: [{ team_id: TEAM, name: "acme" }],
  projects: [{ project_id: PRJ, team_id: TEAM, name: "acme-web", repositories: [{ github_id: 123_456_789_012, github_repo: "acme/web", primary: true }], shared_documents: "acme/docs" }],
  secrets: [
    { holder: "user", name: "NPM_TOKEN", kind: "env", delivery: "always", project_ids: [PRJ] },
    { holder: "user", name: "NPM_TOKEN", kind: "env", delivery: "always", project_ids: [PRJ], account_group: id("acg", 1) },
    { holder: "user", name: "NPM_TOKEN", kind: "env", delivery: "always", project_ids: [PRJ], account_group: "any" },
    { holder: "team", team_id: TEAM, name: "KUBECONFIG", kind: "file", delivery: "ask", project_ids: [] },
    { holder: "project", project_id: PRJ, name: "DB_PASSWORD", kind: "env", delivery: "ask" },
  ],
};
const FILES = Object.keys(ITEMS) as SettingsBackupFile[];

const fileOf = (items: readonly unknown[], over: object = {}) => JSON.stringify({ ...BY, items, ...over });
/** 項目 1 つを、正しい項目と並べて読み、外した理由を返す */
const refusalOf = (file: SettingsBackupFile, item: unknown) => {
  const read = readSettingsBackup(file, fileOf([item, ITEMS[file][0]]));
  if (!read.ok) throw new Error(read.reason);
  expect(read.items.at(-1), "ほかの項目は取り込める").toEqual(ITEMS[file][0]);
  return read.refused;
};
const refusedAs = (reason: string) => [{ index: 0, reason }];

describe("書いて読む", () => {
  it.each(FILES)("%s は、書いた項目と、書いたサーバーの ID と時刻が、そのまま読める", (file) => {
    const { text, refused } = writeSettingsBackup(file, BY, ITEMS[file]);
    expect(refused).toEqual([]);
    expect(readSettingsBackup(file, text)).toEqual({ ok: true, ...BY, items: ITEMS[file], refused: [] });
  });
});

describe("ファイルの外側の形", () => {
  it("JSON でない文・知らないキー・形の違うファイルは、全体を受けない", () => {
    expect(readSettingsBackup("teams", "{")).toEqual({ ok: false, reason: "not_json" });
    expect(readSettingsBackup("teams", fileOf([], { server_url: "https://nd.example.com" }))).toEqual({ ok: false, reason: "unknown_key" });
    expect(readSettingsBackup("teams", fileOf([], { server_id: "acme" }))).toEqual({ ok: false, reason: "shape_invalid" });
    expect(readSettingsBackup("teams", "null")).toEqual({ ok: false, reason: "shape_invalid" });
  });
});

describe("項目ごとの検査", () => {
  it.each<[SettingsBackupFile, object]>([
    ["ndf_user", { key: "run.repairs", value: "3", scope: "pc" }],
    ["account", { key: "notification", kind: "web_push", show_details: false, digest: false, digest_hours: [9], endpoint: "acme" }],
    ["teams", { team_id: TEAM, name: "acme", seats: [] }],
    ["projects", { project_id: PRJ, team_id: TEAM, name: "acme-web", repositories: [{ github_repo: "acme/web", primary: true, installation_id: 1 }] }],
    ["secrets", { ...ITEMS.secrets[2], value: "example" }],
  ])("%s の知らないキーを持つ項目を外す", (file, item) => {
    expect(refusalOf(file, item)).toEqual(refusedAs("unknown_key"));
  });

  it.each<[SettingsBackupFile, unknown]>([
    ["ndf_user", { key: "run.repairs", value: "{" }],
    ["account", { key: "language", value: 1 }],
    ["account", { key: "machine_name", value: "acme-pc" }],
    ["teams", null],
    ["secrets", { ...ITEMS.secrets[2], name: "lower" }],
  ])("%s の形の合わない項目を外す", (file, item) => {
    expect(refusalOf(file, item)).toEqual(refusedAs("shape_invalid"));
  });

  it.each([
    ["GitHub の token", TOKEN, "secret_like"],
    ["AWS の資格情報のファイル", "aws_secret_access_key = example", "secret_like"],
    ["PC の ID", `pc ${id("mch", 1)}`, "machine_value"],
    ["セッションの ID", id("ses", 1), "machine_value"],
    ["通知先の ID", id("dst", 1), "machine_value"],
    ["メールアドレス", "ops@example.com", "email"],
    ["サーバーの URL", "https://nd.example.com", "server_value"],
    ["AWS のアカウント ID", "acme-123456789012", "server_value"],
    ["AWS のアクセスキー", `${"AKIA"}${"EXAMPLE0EXAMPLE0"}`, "server_value"],
    ["AWS の ARN", "arn:aws:iam::123456789012:role/<name>", "server_value"],
    ["AWS の端点", "<name>.cloudfront.net", "server_value"],
  ])("%s を含む項目は、書かず、読むときも受けない", (_what, text, reason) => {
    const items: [SettingsBackupFile, never][] = [
      ["ndf_user", { key: "notify.slack_mention", value: JSON.stringify(text) } as never],
      ["ndf_user", { key: "organizer.commands", value: JSON.stringify({ review: [{ run: text }] }) } as never],
      ["ndf_user", { key: text, value: "1" } as never],
      ["teams", { team_id: TEAM, name: text } as never],
      ["projects", { ...ITEMS.projects[0], name: text } as never],
    ];
    for (const [file, item] of items) {
      expect(refusalOf(file, item)).toEqual(refusedAs(reason));
      const written = writeSettingsBackup(file, BY, [item]);
      expect(written.refused).toEqual(refusedAs(reason));
      expect(written.text).not.toContain(text);
    }
  });

  it("本人のシークレットのアカウントグループは ID か any だけを受け、名前とほかの置き場の欄は受けない", () => {
    const secret = { name: "NPM_TOKEN", kind: "env", delivery: "ask", project_ids: [] };
    expect(refusalOf("secrets", { holder: "user", ...secret, account_group: "acme-client" })).toEqual(refusedAs("shape_invalid"));
    expect(refusalOf("secrets", { holder: "user", ...secret, account_group: id("acg", 1), account_group_name: "acme-client" })).toEqual(refusedAs("unknown_key"));
    expect(refusalOf("secrets", { holder: "team", team_id: TEAM, ...secret, account_group: id("acg", 1) })).toEqual(refusedAs("unknown_key"));
  });

  it("ndf設定の値の中の、\\u で書いた秘密の形と、秘密の値を持つ名前のキーを見つける", () => {
    expect(refusalOf("ndf_user", { key: "notify.slack_mention", value: `"\\u0067${TOKEN.slice(1)}"` })).toEqual(refusedAs("secret_like"));
    expect(refusalOf("ndf_user", { key: "organizer.commands", value: '{"env":{"api_token":"example"}}' })).toEqual(refusedAs("secret_like"));
    expect(refusalOf("ndf_user", { key: "slack.password", value: '"example"' })).toEqual(refusedAs("secret_like"));
  });
});
