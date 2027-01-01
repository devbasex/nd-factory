import { join } from "node:path";
import { RUNTIME_FEATURES, type SettingsBackupHanded } from "@nd-factory/contracts/machine-endpoint";
import { SETTINGS_BACKUP_PATHS, type SettingsBackupItem, writeSettingsBackup } from "@nd-factory/contracts/settings-backup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

// ハートビートで知らされた設定の控えを受け取り、一時のコンテナに書かせて、結果を返すまで（docs/nd-factory/detail/settings-backup.md の「控えの書き出し」。#2130）

const SERVER = "01890a5d-ac96-474b-8cce-00000000000a";
const REPO = "acme/ndf-home";
const DIGEST = "d".repeat(64);
const COMMIT = "a".repeat(40);
// 作り物の秘密の形の値と、端末に固有の値
const SECRET = `ghp_${"Z".repeat(36)}`;
const PC = "mch_01890a5d-ac96-774b-bcce-0000000000a1";
const by = { server_id: SERVER, written_at: "2026-12-01T00:00:00.000Z" };

const handed = (text: string, commit: string | null = null): SettingsBackupHanded => ({ digest: DIGEST, repository: REPO, commit, files: [{ path: SETTINGS_BACKUP_PATHS.ndf_user, text }] });
const clean = writeSettingsBackup("ndf_user", by, [{ key: "run.repairs", value: "31415" }]).text;
/** 検査を通さずに作った控え（API が乗っ取られたとき） */
const dirty = (item: SettingsBackupItem<"ndf_user">): string => JSON.stringify({ ...by, items: [item] });
const said = (outcome: object): CommandResult => ({ code: 0, stdout: `warning\n${JSON.stringify(outcome)}\n`, stderr: "" });

let h: Harness;
let writes: { args: readonly string[]; input: string | undefined }[];
let answer: CommandResult;
let hasImage: boolean;
let dockerVersion: CommandResult;
beforeEach(async () => {
  h = await createHarness();
  writes = [];
  answer = said({ state: "written", commit: COMMIT, pull_number: 7 });
  hasImage = true;
  dockerVersion = { code: 0, stdout: "29.0.0", stderr: "" };
});
afterEach(async () => {
  await h.cleanup();
});

/** 控えを書くコンテナだけを差し替える */
const docker: CommandRunner = async (args, opts) => {
  const at = args.indexOf("settings-backup");
  if (at < 0) return await h.docker.run(args, opts);
  writes.push({ args: args.slice(at), input: opts?.input });
  return answer;
};
/** 認証ボリュームとイメージを用意する側 */
const sessionDocker: CommandRunner = async (args) => {
  if (args[0] === "version") return dockerVersion;
  if (args[0] === "ps") return { code: 0, stdout: "", stderr: "" };
  // 本物の docker と同じく、イメージがあれば ID と組み立てた時刻を出す
  if (args[0] === "image" && hasImage) return { code: 0, stdout: `sha256:${"e".repeat(64)} 2026-12-01T00:00:00Z\n`, stderr: "" };
  return { code: args[0] === "run" || args[1] === "create" ? 0 : 1, stdout: "", stderr: "No such volume" };
};
const start = (): void => h.start({ collector: createCollectorContext(docker, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker });
const pathsOf = (name: string): string[] => h.server.paths.filter((path) => path.endsWith(`/settings_backups/${name}`));

describe("runCommand: 設定の控え", () => {
  it("設定の控えを書けることを、使える機能として知らせる", () => {
    expect(RUNTIME_FEATURES).toContain("settings_backup");
  });

  it("指示を受けて中身を受け取り、サーバーごとのブランチへ書かせて、書いたコミットと番号を返す。中身と要約値はログに出ない", async () => {
    h.server.settingsBackup = handed(clean, "b".repeat(40));
    start();
    await h.runUntil(() => h.server.settingsBackupResults.length > 0);
    expect(writes).toEqual([{ args: ["settings-backup", REPO, `nd-factory/settings-backup-${SERVER}`, "b".repeat(40)], input: JSON.stringify({ files: [{ path: SETTINGS_BACKUP_PATHS.ndf_user, text: clean }] }) }]);
    expect(h.server.settingsBackupResults).toEqual([{ digest: DIGEST, outcome: { state: "written", commit: COMMIT, pull_number: 7 } }]);
    const logs = JSON.stringify([h.io.err, h.io.out]);
    expect(logs).toContain("settings_backup_written");
    for (const hidden of ["31415", "run.repairs", DIGEST, REPO]) expect(logs).not.toContain(hidden);
  });

  it("ほかで変わって止めたことを、開いたままの Pull Request の番号と一緒に返す。結果が届かなければ、書き直さずに送り直す", async () => {
    h.server.settingsBackup = handed(clean);
    answer = said({ state: "stopped", pull_number: 8 });
    h.server.unavailable.add("settings_backups/update");
    start();
    await h.runUntil(() => pathsOf("update").length > 1);
    h.server.unavailable.clear();
    await h.runUntil(() => h.server.settingsBackupResults.length > 0);
    expect(h.server.settingsBackupResults).toEqual([{ digest: DIGEST, outcome: { state: "stopped", pull_number: 8 } }]);
    expect(writes).toHaveLength(1);
  });

  it("今だけ打てなければ結果を送らず、もう一度指示が来たら試し直す。コマンドの出した文はログに出さない", async () => {
    h.server.settingsBackup = handed(clean);
    answer = { code: 19, stdout: "", stderr: `断られた ${SECRET} ${REPO}` };
    start();
    await h.runUntil(() => writes.length > 0);
    await h.runFor(1_000);
    expect(pathsOf("update")).toEqual([]);
    answer = said({ state: "written", commit: COMMIT, pull_number: 7 });
    await h.runUntil(() => h.server.settingsBackupResults.length > 0);
    const logs = JSON.stringify([h.io.err, h.io.out]);
    expect(logs).toContain("exit_19");
    for (const hidden of [SECRET, REPO]) expect(logs).not.toContain(hidden);
  });

  it.each([
    ["秘密の形の値", dirty({ key: "notify.slack_mention", value: JSON.stringify(SECRET) }), SECRET],
    ["PC の ID", dirty({ key: "notify.slack_channel", value: JSON.stringify(PC) }), PC],
  ])("サーバーから届いても、%sを含む控えは書かない", async (_name, text, hidden) => {
    h.server.settingsBackup = handed(text);
    start();
    await h.runUntil(() => JSON.stringify(h.io.err).includes("content_refused"));
    expect(writes).toEqual([]);
    expect(pathsOf("update")).toEqual([]);
    expect(JSON.stringify([h.io.err, h.io.out])).not.toContain(hidden);
  });

  it.each([
    ["コンテナのイメージがまだ無ければ", () => (hasImage = false)],
    ["Docker を使えなければ", () => (dockerVersion = { code: 1, stdout: "", stderr: "Cannot connect" })],
  ])("%s、中身を受け取らない", async (_name, lose) => {
    lose();
    h.server.settingsBackup = handed(clean);
    start();
    await h.runUntil(() => JSON.stringify(h.io.err).includes("container_unavailable"));
    expect([pathsOf("get"), writes]).toEqual([[], []]);
  });

  it("指示が無ければ（トグルが Off のとき）、中身を受け取りに行かず、何も書かない", async () => {
    start();
    await h.runFor(180_000, 10_000);
    expect(h.server.heartbeats.length).toBeGreaterThan(1);
    expect(h.server.paths.filter((path) => path.includes("settings_backups"))).toEqual([]);
    expect(writes).toEqual([]);
  });
});
