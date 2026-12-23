import { settingsBackupGetResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type NdfUserSettingsRow, ndfUserSettingsCodec } from "@nd-factory/contracts/rows/local";
import { settingsBackupKey, type SettingsBackupRow } from "@nd-factory/contracts/rows/local/settings-backups";
import { destinationCodec } from "@nd-factory/contracts/rows/notices";
import { projectCodec, repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { secretCodec, secretValueCodec } from "@nd-factory/contracts/rows/secrets";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import type { FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { settingsBackupGet, settingsBackupUpdate, settingsBackupWanted } from "../../src/modules/local/settings-backups.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { bodyOf, heartbeatBody, newEnv, register, send, serverNonceOf } from "./machine-harness.ts";
import { id, INC, MCH, MCH2, OWNER, TEAM, uuid, world } from "./world.ts";

// 設定の控えを書く指示と、中身の受け渡し（docs/nd-factory/detail/settings-backups.md の「控えの状態」、I38・I43。#2119）

const HOME = id("prj", 0x30);
const AT = "2026-12-01T00:00:00.000Z";
const MINUTE = 60_000;
const COMMIT = "a".repeat(40);
const TOKEN = `${"ghp_"}${"x".repeat(36)}`;
const base = { schema_version: 1, version: 1, incarnation: INC } as const;

const githubOf = (visibility: string) => ({ contents: async () => ({ query: async () => ({ visibility }) }) }) as unknown as GithubApp;

const seedSettings = (table: FakeTable, values: NdfUserSettingsRow["values"]) => table.seed("local", writeRow(ndfUserSettingsCodec, { ...base, user_id: OWNER, values, updated_at: AT }));

// 登録した ndf-home。項目の無いプロジェクトの行は、呼び手が置く
function seedHome(table: FakeTable, project_id = HOME) {
  table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: id("repo", 0x30), project_id, github_repo: "acme/ndf-home", installation_id: 1001, primary: true, added_at: AT }));
  table.seed("users", writeRow(userCodec, { ...base, user_id: OWNER, login_count: 1, display_name: "acme-dev", language: "ja", created_at: AT, work_project_id: project_id }));
}

function setup(visibility = "PRIVATE") {
  const w = world();
  w.project(HOME, TEAM);
  seedHome(w.table);
  seedSettings(w.table, [{ key: "run.repairs", value: "3" }]);
  const db = grantedDb(w.db);
  const on = (machine_id = MCH, enabled_team_ids?: string[]) => ({ machine_id, user_id: OWNER, ...(enabled_team_ids === undefined ? {} : { enabled_team_ids }) });
  const wanted = (machine = on()) => settingsBackupWanted(db, machine, w.now.ms);
  const get = async (machine = on()) => settingsBackupGet(githubOf(visibility), db, machine, w.now.ms);
  const update = (digest: string, outcome: Parameters<typeof settingsBackupUpdate>[2]["outcome"], machine = on()) => settingsBackupUpdate(db, machine, { digest, outcome }, w.now.ms);
  const state = () => w.table.row("local", settingsBackupKey({ user_id: OWNER })) as unknown as SettingsBackupRow | undefined;
  // 指示を出し、中身を渡し、書いた結果を受けるまで
  const writeOnce = async () => {
    expect(await wanted()).toBe(true);
    const { backup } = await get();
    expect(await update(backup!.digest, { state: "written", commit: COMMIT, pull_number: 7 })).toBe("recorded");
    return backup!;
  };
  return { ...w, on, wanted, get, update, state, writeOnce };
}

describe("控えを書く指示", () => {
  it("初めは、まだ書いていないことを残して指示を出す。書き終えるまで、行は残る", async () => {
    const s = setup();
    expect(await s.wanted()).toBe(true);
    expect(s.state()).toMatchObject({ state: "pending", project_id: HOME, commit: null, pull_number: null, handed: null });
    s.now.ms += 60 * MINUTE;
    expect(await s.wanted()).toBe(true);
    expect(s.state()?.state).toBe("pending");
  });

  it("書いた後は、設定が変わったときだけ、もう一度指示を出す。比べるのは 10 分ごと", async () => {
    const s = setup();
    await s.writeOnce();
    expect(s.state()).toMatchObject({ state: "written", commit: COMMIT, pull_number: 7, handed: null });
    s.now.ms += 11 * MINUTE;
    expect(await s.wanted()).toBe(false);
    seedSettings(s.table, [{ key: "run.repairs", value: "4" }]);
    s.now.ms += 9 * MINUTE;
    expect(await s.wanted()).toBe(false);
    s.now.ms += MINUTE;
    expect(await s.wanted()).toBe(true);
    // 前に書いたコミットは、次に書くときの照らしに渡す
    expect(s.state()).toMatchObject({ state: "pending", commit: COMMIT });
    expect((await s.get()).backup?.commit).toBe(COMMIT);
  });

  it("ほかで変わって止めた控えは、設定が変わっても書かせず、Pull Request の番号と前に書いたコミットを残す", async () => {
    const s = setup();
    await s.writeOnce();
    seedSettings(s.table, [{ key: "run.repairs", value: "4" }]);
    s.now.ms += 11 * MINUTE;
    await s.wanted();
    const { backup } = await s.get();
    expect(await s.update(backup!.digest, { state: "stopped", pull_number: 8 })).toBe("recorded");
    expect(s.state()).toMatchObject({ state: "stopped", commit: COMMIT, pull_number: 8 });
    seedSettings(s.table, [{ key: "run.repairs", value: "5" }]);
    s.now.ms += 60 * MINUTE;
    expect(await s.wanted()).toBe(false);
    expect((await s.get()).backup).toBeNull();
  });

  it("ndf-home を別のリポジトリへ差し替えたら、書いていないところからやり直す。サーバーの ID は変えない", async () => {
    const s = setup();
    await s.writeOnce();
    const server = s.state()?.server_id;
    const other = id("prj", 0x31);
    s.project(other, TEAM);
    seedHome(s.table, other);
    expect(await s.wanted()).toBe(true);
    expect(s.state()).toMatchObject({ state: "pending", project_id: other, server_id: server, digest: null, commit: null, pull_number: null });
  });

  it("ndf-home を登録していないか、そのチームを使用しないマシンには、指示も中身も出さない", async () => {
    const s = setup();
    expect(await s.wanted(s.on(MCH, []))).toBe(false);
    expect(s.state()).toBeUndefined();
    await s.wanted();
    expect((await s.get(s.on(MCH, []))).backup).toBeNull();
    s.table.seed("users", writeRow(userCodec, { ...base, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: AT }));
    expect(await s.wanted()).toBe(false);
  });
});

describe("控えの中身の受け渡し", () => {
  it("書いたサーバーのランダムな ID と今の設定を渡し、結果を待つ間はほかのマシンへ渡さない。10 分待っても届かなければ渡し直す", async () => {
    const s = setup();
    await s.wanted();
    const { backup } = await s.get();
    expect(settingsBackupGetResponse.safeParse({ backup, request_interval_seconds: 60 }).success).toBe(true);
    expect(backup).toMatchObject({ repository: "acme/ndf-home", commit: null });
    const ndf = JSON.parse(backup!.files.find(({ path }) => path === "settings/ndf/user.json")!.text) as object;
    expect(ndf).toEqual({ server_id: s.state()?.server_id, written_at: new Date(s.now.ms).toISOString(), items: [{ key: "run.repairs", value: "3" }] });
    expect(await s.wanted(s.on(MCH2))).toBe(false);
    expect((await s.get(s.on(MCH2))).backup).toBeNull();
    // 応答が届かなかったマシンは、もう一度求められる
    expect((await s.get()).backup?.digest).toBe(backup!.digest);
    s.now.ms += 10 * MINUTE;
    expect(await s.wanted(s.on(MCH2))).toBe(true);
    expect((await s.get(s.on(MCH2))).backup).not.toBeNull();
    // 渡し直した後に届いた、前のマシンの結果は受けない
    expect(await s.update(backup!.digest, { state: "written", commit: COMMIT, pull_number: 7 })).toBe("closed");
    expect(s.state()?.state).toBe("pending");
  });

  it("渡した中身と違う要約値の結果は受けない", async () => {
    const s = setup();
    await s.wanted();
    await s.get();
    expect(await s.update("f".repeat(64), { state: "written", commit: COMMIT, pull_number: 7 })).toBe("closed");
  });

  it.each(["PUBLIC", "INTERNAL"])("ndf-home が %s なら、中身を渡さない（I38）", async (visibility) => {
    const s = setup(visibility);
    await s.wanted();
    expect(await s.get()).toEqual({ backup: null, reason: "repository_not_private" });
    expect(s.state()).toMatchObject({ state: "pending", handed: null });
  });
});

describe("マシンの経路", () => {
  // 秘密の値・通知先・マシンの ID を DB に置いた持ち主と、照合を通るマシン
  async function routes(isOn: boolean) {
    const lines: string[] = [];
    const e = await newEnv({ local: { github: githubOf("PRIVATE") }, logSink: (line) => lines.push(line) });
    const { table } = e;
    table.seed("projects", writeRow(projectCodec, { ...base, project_id: HOME, name: "ndf-home", current_team_id: TEAM, progress_db_state: "none", progress_db_rotation_seq: 0, progress_db_rotation_pending: false, progress_db_rotation_attempts: 0, running_sprints: 0, gh_token_generation: 0, created_at: AT }));
    seedHome(table);
    seedSettings(table, [{ key: "run.repairs", value: "31415" }, { key: "notify.slack_mention", value: JSON.stringify(TOKEN) }, { key: "notify.slack_channel", value: JSON.stringify(MCH) }]);
    const secret_id = `sec_${uuid(0x71)}`;
    table.seed("secrets", writeRow(secretCodec, { ...base, secret_id, holder_id: OWNER, name: "NPM_TOKEN", kind: "env", delivery: "ask", has_value: true, updated_by: OWNER, updated_at: AT }));
    table.seed("secrets", writeRow(secretValueCodec, { ...base, schema_version: 2, secret_id, holder_id: OWNER, ciphertext: new TextEncoder().encode("example-ciphertext") }));
    table.seed("notices", writeRow(destinationCodec, { ...base, destination_id: `dst_${uuid(0x72)}`, user_id: OWNER, kind: "slack", secret_name: "acme/notify/example", fingerprint: "b".repeat(64), last4: "zz9z", state: "active", created_at: AT }));
    if (isOn) table.seed("saas", writeRow(globalFlagCodec, { ...base, name: "settings_backup", on: true, updated_at: AT }));
    const first = await register(e);
    let nonce = first.nonce;
    const post = async (route: string, body: unknown) => {
      const response = await send(e, { path: `/v1/machine/settings_backups/${route}`, token: first.token, nonce, body });
      nonce = serverNonceOf(response);
      expect(response.statusCode).toBe(200);
      return { body: bodyOf(response), text: response.body };
    };
    const state = () => table.row("local", settingsBackupKey({ user_id: OWNER }));
    return { e, lines, first, post, state };
  }

  it("トグルが On なら、指示を出して中身を渡し、結果を残す。秘密の値と、端末と PC に固有の値は渡さない", async () => {
    const r = await routes(true);
    expect(bodyOf(r.first.response)["has_settings_backup"]).toBe(true);
    const { body, text } = await r.post("get", {});
    const { digest } = body["backup"] as { digest: string };
    expect(text).toContain("31415");
    expect(text).toContain("NPM_TOKEN");
    expect(text).toContain("slack");
    for (const hidden of [TOKEN, "example-ciphertext", MCH, "acme-pc", "dst_", "zz9z", "b".repeat(64), "acme/notify"]) expect(text).not.toContain(hidden);
    expect((await r.post("update", { digest, outcome: { state: "written", commit: COMMIT, pull_number: 7 } })).body["result"]).toBe("recorded");
    expect(r.state()).toMatchObject({ state: "written", commit: COMMIT, pull_number: 7 });
  });

  it("中身と要約値を、ログにも操作の記録にも出さない。外した項目は、ファイルの種類と理由だけを残す", async () => {
    const r = await routes(true);
    const { body } = await r.post("get", {});
    const { digest } = body["backup"] as { digest: string };
    await r.post("update", { digest, outcome: { state: "stopped", pull_number: 7 } });
    const logs = r.lines.join("\n");
    const audits = JSON.stringify(r.e.table.rows("audit"));
    expect(logs).toContain("secret_like");
    expect(audits).toContain("machine.settings_backups.get");
    expect(audits).toContain("machine.settings_backups.update");
    for (const hidden of [TOKEN, "31415", "run.repairs", "notify.slack", "NPM_TOKEN", "acme/ndf-home", "example-ciphertext", digest]) {
      expect(logs).not.toContain(hidden);
      expect(audits).not.toContain(hidden);
    }
  });

  it("トグルが Off なら、指示も中身も返さず、状態の行も作らない", async () => {
    const r = await routes(false);
    expect(bodyOf(r.first.response)).not.toHaveProperty("has_settings_backup");
    expect((await r.post("get", {})).body["backup"]).toBeNull();
    expect(r.state()).toBeUndefined();
  });

  it("一時停止の間は、指示を出さない", async () => {
    const r = await routes(true);
    const paused = await send(r.e, { token: r.first.token, nonce: r.first.nonce, body: heartbeatBody({ paused: true }) });
    expect(paused.statusCode).toBe(200);
    expect(bodyOf(paused)).not.toHaveProperty("has_settings_backup");
  });

  it("中身を渡した後にトグルを Off にしても、書いた結果は残す", async () => {
    const r = await routes(true);
    const { digest } = (await r.post("get", {})).body["backup"] as { digest: string };
    r.e.table.seed("saas", writeRow(globalFlagCodec, { ...base, version: 2, name: "settings_backup", on: false, updated_at: AT }));
    r.e.clock.ms += MINUTE;
    expect((await r.post("update", { digest, outcome: { state: "written", commit: COMMIT, pull_number: null } })).body["result"]).toBe("recorded");
  });
});
