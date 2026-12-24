import { resolve } from "node:path";
import type { SettingsBackupHanded, SettingsBackupUpdateRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type NdfSettingDefinition, type NdfUserSettingsRow, ndfUserSettingsCodec, ndfUserSettingsKey } from "@nd-factory/contracts/rows/local";
import { destinationCodec } from "@nd-factory/contracts/rows/notices";
import { githubInstallationCodec, repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { secretCodec } from "@nd-factory/contracts/rows/secrets";
import { userCodec, type UserRow } from "@nd-factory/contracts/rows/users";
import { SETTINGS_BACKUP_PATHS, type SettingsBackupFile } from "@nd-factory/contracts/settings-backup";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FrameState, RouteClient } from "../src/app/operations.ts";
import { NdfHomeBackup } from "../src/screens/work/ndf-home-backup.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";
import { clientOf, io } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// サーバー A の控えの書き出しから、サーバー B のフロントでの差分・取り込みの案・確定・書き直しまでを通す
// （docs/nd-factory/detail/settings-backup.md の「取り込み」、I43・P2。#2193）。API のハンドラー・nd ランタイムの書き出し・session.sh・git は本物で、
// 表と GitHub の API だけを偽にする。apps/* どうしは import しないので、e2e/support/local-api.ts と同じくファイルをパスで読む

const load = async <T,>(path: string): Promise<T> => (await import(/* @vite-ignore */ resolve(import.meta.dirname, "../../..", path))) as T;

type Item = Record<string, unknown>;
type Machine = { machine_id: string; user_id: string };
type World = {
  table: { seed(table: string, row: unknown): void; rows(table: string): Item[]; row(table: string, key: object): Item | undefined };
  db: unknown;
  now: { ms: number };
  project(id: string, team: string, over: object): void;
  call(me: unknown, operation: string, item: object, keyed: boolean): Promise<{ ok: boolean; item: Item }>;
};
type Repository = {
  git(args: string): Promise<string>;
  upstream(command: string): Promise<string>;
  prs(): Promise<Item[]>;
  session(args: readonly string[], input: string): Promise<{ code: number; stdout: string; stderr: string }>;
  remove(): Promise<void>;
};
type Written = { result: SettingsBackupUpdateRequest | null; reason?: string };

const { createBackupRepository } = await load<{ createBackupRepository(name: string): Promise<Repository> }>("apps/nd-runtime/test/fixtures/settings-backup-repository.ts");
const { writeSettingsBackup } = await load<{ writeSettingsBackup(deps: object, backup: SettingsBackupHanded): Promise<Written> }>("apps/nd-runtime/src/settings-backups.ts");
const { fakeBackupGithub } = await load<{ fakeBackupGithub(files: () => Promise<object>, options: object): unknown }>("apps/api/test/modules/settings-backup-github.ts");
const { world, human } = await load<{ world(options: object): World; human(userId: string): unknown }>("apps/api/test/modules/world.ts");
const { ndfSettingReportsCreate } = await load<{ ndfSettingReportsCreate(db: unknown, at: object, report: object, nowMs: number): Promise<unknown> }>("apps/api/src/modules/local/ndf-settings.ts");
const { settingsBackupGet, settingsBackupUpdate, settingsBackupWanted } = await load<{
  settingsBackupWanted(db: unknown, machine: Machine, nowMs: number): Promise<boolean>;
  settingsBackupGet(github: unknown, db: unknown, machine: Machine, nowMs: number): Promise<{ backup: SettingsBackupHanded | null }>;
  settingsBackupUpdate(db: unknown, machine: Machine, request: SettingsBackupUpdateRequest, nowMs: number): Promise<string>;
}>("apps/api/src/modules/local/settings-backups.ts");

const uuid = (n: number) => `01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}`;
const [OWNER, TEAM, MCH] = [`usr_${uuid(1)}`, `team_${uuid(1)}`, `mch_${uuid(1)}`] as const;
const [HOME, SITE] = [`prj_${uuid(0x30)}`, `prj_${uuid(0x31)}`] as const;
const REPO = "acme/ndf-home";
const AT = "2026-12-01T00:00:00.000Z";
const HOUR = 3_600_000;
const base = { schema_version: 1, version: 1, incarnation: "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b" } as const;

// 作り物の秘密の値と、A の端末と PC に固有の値
const TOKEN = `${"ghp_"}${"x".repeat(36)}`;
const CIPHERTEXT = "example-ciphertext";
const SECRETS = [TOKEN, CIPHERTEXT];
const [FINGERPRINT_A, FINGERPRINT_B] = ["b".repeat(64), "c".repeat(64)] as const;
const [DST_A, DST_B] = [`dst_${uuid(0x72)}`, `dst_${uuid(0x82)}`] as const;
const OF_A = [MCH, FINGERPRINT_A, DST_A, "zz9z", "acme/notify"];

const definition = (key: string, type: "integer" | "string"): NdfSettingDefinition => ({ key, description: "", description_en: null, unit: null, class: "normal", scopes: ["user"], pending: false, settable: true, rule: { type } });
const DEFINITIONS = [definition("run.repairs", "integer"), definition("notify.slack_channel", "string"), definition("notify.slack_mention", "string"), definition("example.place", "string")];
const setting = (key: string, value: unknown) => ({ key, value: JSON.stringify(value) });

let repository: Repository;

/** ndf-home をつないだサーバー 1 つ。表は別々で、GitHub のリポジトリだけを共有する */
async function server(values: NdfUserSettingsRow["values"], profile: Partial<UserRow> = {}) {
  const lines: string[] = [];
  const files = async () => {
    const paths = (await repository.git("ls-tree -r --name-only main")).split("\n");
    const found = (Object.entries(SETTINGS_BACKUP_PATHS) as [SettingsBackupFile, string][]).filter(([, path]) => paths.includes(path));
    return Object.fromEntries(await Promise.all(found.map(async ([file, path]) => [file, await repository.git(`show main:${path}`)] as const)));
  };
  const github = fakeBackupGithub(files, { commit: () => repository.git("rev-parse main"), allowed: ["acme/new-site"] });
  const w = world({ github, logSink: (line: string) => lines.push(line), notices: { send: async () => "sent", secrets: {} } });
  const at = () => new Date(w.now.ms).toISOString();
  w.project(HOME, TEAM, { name: "ndf-home" });
  w.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: `repo_${uuid(0x30)}`, project_id: HOME, github_repo: REPO, installation_id: 1001, primary: true, added_at: AT }));
  w.table.seed("projects", writeRow(githubInstallationCodec, { ...base, team_id: TEAM, user_id: OWNER, installation_id: 1001, repository_ids: [1], linked_at: AT }));
  w.table.seed("users", writeRow(userCodec, { ...base, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: AT, work_project_id: HOME, ...profile }));
  await ndfSettingReportsCreate(w.db, { machine_id: MCH, places: [] }, { reading: { place: "pc", ndf_version: "12.7.0", definitions_digest: "a".repeat(64), problem: null, values: [], unknown: [], read_at: AT }, definitions: DEFINITIONS }, w.now.ms);
  const set = (next: NdfUserSettingsRow["values"]) => w.table.seed("local", writeRow(ndfUserSettingsCodec, { ...base, user_id: OWNER, values: next, updated_at: at() }));
  set(values);
  const secret = (secret_id: `sec_${string}`) => {
    w.table.seed("secrets", writeRow(secretCodec, { ...base, secret_id, holder_id: OWNER, name: "NPM_TOKEN", kind: "env", delivery: "ask", has_value: true, updated_by: OWNER, updated_at: AT }));
    // 暗号文の行。jsdom では行の形の検査がバイト列を通さないので、直に置く
    w.table.seed("secrets", { pk: `HOLDER#${OWNER}`, sk: `VALUE#${secret_id}`, secret_id, holder_id: OWNER, ciphertext: CIPHERTEXT });
  };
  const slack = (destination_id: typeof DST_A | typeof DST_B, last4: string, show_details: boolean) =>
    w.table.seed("notices", writeRow(destinationCodec, { ...base, destination_id, user_id: OWNER, kind: "slack", secret_name: "acme/notify/example", fingerprint: destination_id === DST_A ? FINGERPRINT_A : FINGERPRINT_B, last4, state: "active", show_details, created_at: AT }));
  const machine = { machine_id: MCH, user_id: OWNER };
  /** 1 時間後のハートビートから、nd ランタイムがリポジトリに書いて結果を返すまで。指示が無ければ null */
  const heartbeat = async (): Promise<string | null> => {
    w.now.ms += HOUR;
    if (!(await settingsBackupWanted(w.db, machine, w.now.ms))) return null;
    const { backup } = await settingsBackupGet(github, w.db, machine, w.now.ms);
    if (backup === null) return null;
    const docker = async (args: readonly string[], { input }: { input: string }) => {
      const ran = await repository.session(args, input);
      lines.push(ran.stdout, ran.stderr);
      return ran;
    };
    const { result, reason } = await writeSettingsBackup({ docker, argsOf: (command: readonly string[]) => command }, backup);
    if (result === null) throw new Error(reason);
    expect(await settingsBackupUpdate(w.db, machine, result, w.now.ms)).toBe("recorded");
    return result.outcome.state;
  };
  const current = () => w.table.row("local", ndfUserSettingsKey({ user_id: OWNER }))?.["values"];
  /** 設定の「ndf-home」の「設定の控え」を、このサーバーの API につないで開く */
  const open = async () => {
    unmountAll();
    const reads = ["settings_backups.get", "setting_plans.list", "notification_targets.list"];
    const writes = ["settings_backups.overwrite", "settings_backups.complete_import", "setting_plans.import", "setting_plans.apply"];
    const replies: unknown[] = [];
    const answer = (name: string) => async (item: Item) => {
      const { idempotency_key: key, ...rest } = item;
      const result = await w.call(human(OWNER), name, rest, key !== undefined);
      replies.push(result);
      return result;
    };
    const { client, calls } = clientOf(Object.fromEntries([...reads, ...writes].map((name) => [name, answer(name)])));
    const frame: FrameState = { projectNames: new Map(), projectTeams: new Map(), teams: [{ team_id: TEAM, name: "acme", my_role: "owner" }], role: () => "owner" };
    const { host } = render(<NdfHomeBackup client={client as unknown as RouteClient<"R14">} io={io} frame={frame} projectId={HOME} />, {}, "/me?item=work");
    const called = (name: string) => calls.filter((c) => c.name === name).length;
    const state = () => host.querySelector("[data-backup-state]")?.getAttribute("data-backup-state");
    await until(() => expect(state()).toBeDefined());
    return { host, called, state, replies };
  };
  return { ...w, lines, set, secret, heartbeat, slack, values: current, open };
}

/** 読み出しと描き直しを進めながら、満たすまで待つ */
const until = async (check: () => void) => {
  const deadline = Date.now() + 10_000;
  for (;;) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    try {
      return check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
};
/** サーバーが書いた控えの、ファイルの項目 */
const itemsOn = async (ref: string, file: SettingsBackupFile): Promise<Item[]> => (JSON.parse(await repository.git(`show ${ref}:${SETTINGS_BACKUP_PATHS[file]}`)) as { items: Item[] }).items;
const submitOf = (host: HTMLElement) => [...host.querySelectorAll("button")].find((button) => /^選んだ \d+ 件を取り込む$/.test(button.textContent ?? ""));
const confirmOf = (host: HTMLElement) => [...host.querySelector('[data-part="import-plan"]')!.querySelectorAll("button")][0];

/** 秘密の値と、端末と PC に固有の値を混ぜた、サーバー A */
async function serverA() {
  const a = await server([setting("run.repairs", 4), setting("notify.slack_channel", "dev"), setting("notify.slack_mention", TOKEN), setting("example.place", MCH)], { language: "en", conversation_language: "en", time_zone: "Asia/Tokyo" });
  a.secret(`sec_${uuid(0x71)}`);
  a.slack(DST_A, "zz9z", true);
  a.project(SITE, TEAM, { name: "新しいサイト" });
  a.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: `repo_${uuid(0x31)}`, project_id: SITE, github_repo: "acme/new-site", installation_id: 1001, primary: true, added_at: AT }));
  return a;
}

beforeEach(async () => {
  installLocks();
  repository = await createBackupRepository(REPO);
});
afterEach(async () => {
  unmountAll();
  await repository.remove();
});

describe("サーバー A の控えを、サーバー B で引き継ぐ", { timeout: 60_000 }, () => {
  it("食い違うと、本人がフロントで選ぶまでどちらも変わらず、取り込みを確定すると B に入り、書き直した後の A の変更も消えない。秘密の値と固有の値は、どこにも出ない", async () => {
    const a = await serverA();
    expect(await a.heartbeat()).toBe("written");
    expect(await itemsOn("main", "ndf_user")).toEqual([setting("notify.slack_channel", "dev"), setting("run.repairs", 4)]);
    expect(await itemsOn("main", "secrets")).toMatchObject([{ name: "NPM_TOKEN", holder: "user" }]);
    const written = await repository.git("rev-parse main");

    // B は別の値を持っているので、控えを上書きせずに止まる
    const mine = [setting("run.repairs", 3)];
    const taken = [setting("run.repairs", 4), setting("notify.slack_channel", "dev")];
    const b = await server(mine);
    b.slack(DST_B, "ab01", false);
    expect(await b.heartbeat()).toBe("stopped");
    const { host, state, replies } = await b.open();
    expect(state()).toBe("stopped");
    expect(host.textContent).toContain("ほかで変わった控えがあります");
    expect(await b.heartbeat()).toBeNull();
    expect([await repository.git("rev-parse main"), b.values()]).toEqual([written, mine]);

    // 「取り込む」で差分を選び、案にする。案にしただけでは変わらない
    click(buttonNamed(host, "取り込む"));
    expect(host.querySelector('[data-part="import-secrets"]')?.textContent).toContain("NPM_TOKEN");
    expect(host.textContent).toContain("run.repairs: 3 → 4");
    click(submitOf(host));
    await until(() => expect(host.querySelector('[data-part="import-plan"]')).not.toBeNull());
    expect(b.values()).toEqual(mine);

    // どの通知先に当てるかと、作るプロジェクトのチームは、本人が選ぶ（P2）
    click(host.querySelector('[data-change="notification_target"] input'));
    const team = host.querySelector<HTMLSelectElement>('[data-change="project_create"] select')!;
    act(() => {
      team.value = TEAM;
      team.dispatchEvent(new Event("change", { bubbles: true }));
    });
    click(confirmOf(host));
    // 登録し直していないシークレットが残っているので、控えは止まったまま
    await until(() => expect(host.querySelector('[data-part="finish-note"]')?.textContent).toContain("まだ取り込んでいないものがある"));
    expect(state()).toBe("stopped");
    expect(b.values()).toEqual(expect.arrayContaining(taken));
    expect(b.table.row("notices", { pk: `USER#${OWNER}`, sk: `DEST#${DST_B}` })).toMatchObject({ show_details: true });
    expect(b.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" })).toMatchObject({ language: "en", conversation_language: "en", time_zone: "Asia/Tokyo" });
    expect(b.table.rows("projects")).toEqual(expect.arrayContaining([expect.objectContaining({ name: "新しいサイト", current_team_id: TEAM })]));
    expect(b.table.rows("secrets")).toEqual([]);
    expect(await b.heartbeat()).toBeNull();

    // シークレットを B で登録し直すと、取り込みを終えられ、B が控えを書き直す
    b.secret(`sec_${uuid(0x81)}`);
    const again = await b.open();
    click(buttonNamed(again.host, "取り込む"));
    await until(() => expect(again.state()).toBe("pending"));
    expect(again.called("settings_backups.complete_import")).toBe(1);
    expect(await b.heartbeat()).toBe("written");
    const rewritten = await repository.git("rev-parse main");
    expect(rewritten).not.toBe(written);
    expect(await itemsOn("main", "ndf_user")).toEqual([setting("notify.slack_channel", "dev"), setting("run.repairs", 4)]);

    // B が書いた後に A の設定が変わっても、A は B の控えを消さずに止まり、A の値も残る
    const later = [setting("run.repairs", 5)];
    a.set(later);
    expect(await a.heartbeat()).toBe("stopped");
    expect((await a.open()).state()).toBe("stopped");
    expect([await repository.git("rev-parse main"), a.values()]).toEqual([rewritten, later]);

    const inRepository = (await repository.git("log --all -m -p --format=%B")) + JSON.stringify(await repository.prs());
    const shown = JSON.stringify([replies, again.replies]) + host.textContent;
    const logs = [a, b].flatMap(({ lines }) => lines).join("\n");
    const audits = JSON.stringify([a, b].flatMap(({ table }) => table.rows("audit")));
    expect(audits).toContain("setting_plans.import");
    for (const hidden of [...SECRETS, ...OF_A]) for (const place of [inRepository, shown]) expect(place).not.toContain(hidden);
    for (const hidden of SECRETS) for (const place of [logs, audits]) expect(place).not.toContain(hidden);
  });

  it("控えに書き足された秘密の値と固有の値は取り込まず、値を出さない。残りを捨てて上書きすると、B の設定だけになる", async () => {
    await (await serverA()).heartbeat();
    const path = SETTINGS_BACKUP_PATHS.ndf_user;
    const added = JSON.stringify([setting("notify.slack_mention", TOKEN), setting("example.place", MCH)]);
    await repository.upstream(`jq --argjson added '${added}' '.items += $added' ${path} > ../new.json && mv ../new.json ${path}`);
    const seen = await repository.git("rev-parse main");
    const mine = [setting("run.repairs", 3)];
    const b = await server(mine);
    expect(await b.heartbeat()).toBe("stopped");
    const { host, state, replies } = await b.open();
    click(buttonNamed(host, "取り込む"));
    expect([...host.querySelectorAll('[data-part="import-refused"] li')].map((li) => li.textContent)).toEqual([expect.stringContaining("秘密の値のような文字"), expect.stringContaining("ndf設定 の 4 番目")]);
    expect(await repository.git("rev-parse main")).toBe(seen);
    click(buttonNamed(host, "こちらで上書きする"));
    click(buttonNamed(document.querySelector("dialog")!, "こちらで上書きする"));
    await until(() => expect(state()).toBe("pending"));
    expect(await b.heartbeat()).toBe("written");
    expect([await itemsOn("main", "ndf_user"), b.values()]).toEqual([mine, mine]);
    const shown = JSON.stringify(replies) + host.textContent;
    for (const hidden of [TOKEN, MCH]) expect(shown).not.toContain(hidden);
    for (const place of [b.lines.join("\n"), JSON.stringify(b.table.rows("audit"))]) expect(place).not.toContain(TOKEN);
  });
});
