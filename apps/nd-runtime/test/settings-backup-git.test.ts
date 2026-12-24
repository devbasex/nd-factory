import { SETTINGS_BACKUP_PATHS, writeSettingsBackup } from "@nd-factory/contracts/settings-backup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBackupRepository } from "./fixtures/settings-backup-repository.ts";

// 設定の控えの書き出し（session.sh の settings-backup）を、本物の git で打つ（docs/nd-factory/detail/settings-backup.md の「控えの書き出し」。#2130）

const REPO = "acme/ndf-home";
const A = "01890a5d-ac96-474b-8cce-00000000000a";
const B = "01890a5d-ac96-474b-8cce-00000000000b";
const PATHS = Object.values(SETTINGS_BACKUP_PATHS);

let repository: Awaited<ReturnType<typeof createBackupRepository>>;
const sh = async (command: string): Promise<string> => await repository.sh(command);
const git = async (args: string): Promise<string> => await repository.git(args);
const upstream = async (command: string, branch?: string): Promise<string> => await repository.upstream(command, branch);
const prs = async (): Promise<Record<string, unknown>[]> => await repository.prs();

type Settings = { theme?: "quiet-light" | "monokai"; repairs?: string; at?: string };
/** サーバー 1 つが API から受ける控えの中身 */
const filesOf = (server_id: string, { theme = "quiet-light", repairs = "3", at = "2026-12-01T00:00:00.000Z" }: Settings) => {
  const by = { server_id, written_at: at };
  return [
    { path: SETTINGS_BACKUP_PATHS.ndf_user, text: writeSettingsBackup("ndf_user", by, [{ key: "run.repairs", value: repairs }]).text },
    { path: SETTINGS_BACKUP_PATHS.account, text: writeSettingsBackup("account", by, [{ key: "color_theme", value: theme }]).text },
    ...(["teams", "projects", "secrets"] as const).map((file) => ({ path: SETTINGS_BACKUP_PATHS[file], text: writeSettingsBackup(file, by, []).text })),
  ];
};
type Answer = { state: string; commit?: string; pull_number: number | null };
const branchOf = (server: string): string => `nd-factory/settings-backup-${server}`;
const backup = async (server: string, commit: string | undefined, settings: Settings = {}, more: Record<string, string> = {}) => {
  const { code, stdout } = await repository.session(["settings-backup", REPO, branchOf(server), commit ?? ""], JSON.stringify({ files: filesOf(server, settings) }), more);
  return { code, answer: code === 0 ? (JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Answer) : null };
};
const itemsOn = async (ref: string, file: "ndf_user" | "account"): Promise<unknown> => (JSON.parse(await git(`show ${ref}:${SETTINGS_BACKUP_PATHS[file]}`)) as { items: unknown }).items;
const REPAIRS = (value: string) => [{ key: "run.repairs", value }];
const THEME = (value: string) => [{ key: "color_theme", value }];

beforeEach(async () => {
  repository = await createBackupRepository(REPO);
});
afterEach(async () => {
  await repository.remove();
});

// 1 件ごとに git と jq を何十回も起こすので、混んだ PC では既定の 5 秒に収まらない
describe("settings-backup", { timeout: 30_000 }, () => {
  it("控えのファイルだけを変える Pull Request を作ってマージし、書いたコミットを答える。設定が変われば、次の Pull Request で書く", async () => {
    const first = await backup(A, undefined);
    expect(first).toMatchObject({ code: 0, answer: { state: "written", pull_number: 41 } });
    expect((await git("ls-tree -r --name-only main")).split("\n").sort()).toEqual(["memo.md", ...PATHS].sort());
    expect([await itemsOn("main", "ndf_user"), await itemsOn("main", "account")]).toEqual([REPAIRS("3"), THEME("quiet-light")]);
    expect(await git(`log -1 --format='%an <%ae>' ${first.answer!.commit!}`)).toBe("acme-dev <7+acme-dev@users.noreply.github.com>");
    // 人がほかのファイルを足しても、控えを書ける
    await upstream("echo more >> memo.md");
    expect((await backup(A, first.answer!.commit, { repairs: "4" })).answer).toMatchObject({ state: "written", pull_number: 42 });
    expect(await itemsOn("main", "ndf_user")).toEqual(REPAIRS("4"));
    expect(await git("show main:memo.md")).toBe("memo\nmore");
    expect(await prs()).toMatchObject([{ state: "MERGED" }, { state: "MERGED", headRefName: branchOf(A), baseRefName: "main" }]);
  });

  it("リポジトリの控えが既に同じ項目なら、書いた時刻が違っても何も書かず、今のコミットを答える", async () => {
    await backup(A, undefined);
    const head = await git("rev-parse main");
    expect((await backup(B, undefined, { at: "2026-12-02T00:00:00.000Z" })).answer).toEqual({ state: "written", commit: head, pull_number: null });
    expect([await git("rev-parse main"), (await prs()).length]).toEqual([head, 1]);
  });

  it("2 つのサーバーで食い違えば、控えを上書きもマージもせず、Pull Request を開いたままにする。もう一度打っても増えない", async () => {
    await backup(A, undefined);
    const written = await git("rev-parse main");
    // まだ書いていないサーバー B が、A の控えを見つける
    expect((await backup(B, undefined, { theme: "monokai" })).answer).toEqual({ state: "stopped", pull_number: 42 });
    const tip = await git(`rev-parse ${branchOf(B)}`);
    expect((await backup(B, undefined, { theme: "monokai" })).answer).toEqual({ state: "stopped", pull_number: 42 });
    expect([await git("rev-parse main"), await git(`rev-parse ${branchOf(B)}`)]).toEqual([written, tip]);
    expect([await itemsOn("main", "account"), await itemsOn(branchOf(B), "account")]).toEqual([THEME("quiet-light"), THEME("monokai")]);
    expect(await prs()).toMatchObject([{ state: "MERGED" }, { number: 42, state: "OPEN" }]);
  });

  it("ほかのサーバーの控えを人がマージした後は、前に書いたサーバーも、上書きせずに止める", async () => {
    const first = await backup(A, undefined);
    await backup(B, undefined, { theme: "monokai" });
    await repository.merge(42, await git(`rev-parse ${branchOf(B)}`));
    expect(await itemsOn("main", "account")).toEqual(THEME("monokai"));
    expect((await backup(A, first.answer!.commit, { repairs: "4" })).answer).toEqual({ state: "stopped", pull_number: 43 });
    expect(await itemsOn("main", "account")).toEqual(THEME("monokai"));
  });

  it("止めた後に、本人が見た控えのコミットを渡されれば、間に相手がまた書いていても、同じ Pull Request で上書きする", async () => {
    const first = await backup(A, undefined);
    await backup(B, undefined, { theme: "monokai" });
    await backup(A, first.answer!.commit, { repairs: "4", at: "2026-12-02T00:00:00.000Z" });
    const seen = await git("rev-parse main");
    // 控えのほかのファイルが後から変わっても、止めない
    await upstream("echo more >> memo.md");
    expect((await backup(B, seen, { theme: "monokai" })).answer).toMatchObject({ state: "written", pull_number: 42 });
    expect([await itemsOn("main", "ndf_user"), await itemsOn("main", "account")]).toEqual([REPAIRS("3"), THEME("monokai")]);
    expect(await git("show main:memo.md")).toBe("memo\nmore");
  });

  it("本人が見た後に控えがまた変わっていれば、上書きせずに止めたままにする", async () => {
    const first = await backup(A, undefined);
    await backup(B, undefined, { theme: "monokai" });
    const seen = await git("rev-parse main");
    await backup(A, first.answer!.commit, { repairs: "4", at: "2026-12-02T00:00:00.000Z" });
    expect((await backup(B, seen, { theme: "monokai" })).answer).toEqual({ state: "stopped", pull_number: 42 });
    expect([await itemsOn("main", "ndf_user"), await itemsOn("main", "account")]).toEqual([REPAIRS("4"), THEME("quiet-light")]);
  });

  it("前に書いた控えを人が直すか消していても、マージせずに止める", async () => {
    const { commit } = (await backup(A, undefined)).answer!;
    await upstream(`git rm -q ${SETTINGS_BACKUP_PATHS.account}`);
    expect((await backup(A, commit, { repairs: "4" })).answer).toEqual({ state: "stopped", pull_number: 42 });
    expect(await itemsOn("main", "ndf_user")).toEqual(REPAIRS("3"));
  });

  it("比べた後に同じ控えが変わっていれば、マージできずに止める。別の控えが変わっていれば両方を残し、次に書くときに止める", async () => {
    const { commit } = (await backup(A, undefined)).answer!;
    const edit = (file: "ndf_user" | "account", from: string, to: string): string => `rm -rf race && git clone -q origin.git race && cd race && sed -i 's/${from}/${to}/' ${SETTINGS_BACKUP_PATHS[file]} && git -c user.name=x -c user.email=ops@example.com commit -qam x && git push -q origin main`;
    const second = await backup(A, commit, { repairs: "4" }, { BEFORE_MERGE: edit("account", "quiet-light", "monokai") });
    expect(second.answer).toMatchObject({ state: "written", pull_number: 42 });
    expect([await itemsOn("main", "ndf_user"), await itemsOn("main", "account")]).toEqual([REPAIRS("4"), THEME("monokai")]);
    expect((await backup(A, second.answer!.commit, { repairs: "5" })).answer).toEqual({ state: "stopped", pull_number: 43 });
    expect([await itemsOn("main", "ndf_user"), await itemsOn("main", "account")]).toEqual([REPAIRS("4"), THEME("monokai")]);
  });

  it("比べた後に同じ所が変わって、マージがぶつかれば止める", async () => {
    const { commit } = (await backup(A, undefined)).answer!;
    const race = `rm -rf race && git clone -q origin.git race && cd race && sed -i 's/"3"/"9"/' ${SETTINGS_BACKUP_PATHS.ndf_user} && git -c user.name=x -c user.email=ops@example.com commit -qam x && git push -q origin main`;
    expect((await backup(A, commit, { repairs: "4" }, { BEFORE_MERGE: race })).answer).toEqual({ state: "stopped", pull_number: 42 });
    expect(await itemsOn("main", "ndf_user")).toEqual(REPAIRS("9"));
  });

  it("マージだけができなければ失敗にし、打ち直したら同じ Pull Request で続ける。間に設定が変わっても増やさない", async () => {
    expect(await backup(A, undefined, {}, { NO_MERGE: "1" })).toMatchObject({ code: 22 });
    const tip = await git(`rev-parse ${branchOf(A)}`);
    expect(await backup(A, undefined, {}, { NO_MERGE: "1" })).toMatchObject({ code: 22 });
    expect(await git(`rev-parse ${branchOf(A)}`)).toBe(tip);
    expect((await backup(A, undefined, { repairs: "4" })).answer).toMatchObject({ state: "written", pull_number: 41 });
    expect(await itemsOn("main", "ndf_user")).toEqual(REPAIRS("4"));
  });

  it("マージした後に結果を返せず、間に設定が変わっても、自分の書いた控えをほかの変更と取り違えない", async () => {
    const { commit } = (await backup(A, undefined)).answer!;
    await backup(A, commit, { repairs: "4" });
    expect((await backup(A, commit, { repairs: "5" })).answer).toMatchObject({ state: "written", pull_number: 43 });
  });

  it("人が控えのブランチを直してマージした中身は、上書きせずに止める", async () => {
    await backup(A, undefined, {}, { NO_MERGE: "1" });
    await upstream(`sed -i 's/quiet-light/monokai/' ${SETTINGS_BACKUP_PATHS.account}`, branchOf(A));
    await repository.merge(41, await git(`rev-parse ${branchOf(A)}`));
    expect((await backup(A, undefined, { repairs: "4" })).answer).toEqual({ state: "stopped", pull_number: 42 });
    expect(await itemsOn("main", "account")).toEqual(THEME("monokai"));
  });

  it("private でない・ログインが無い・書けない・コミットの無いリポジトリには、ブランチも Pull Request も作らない（I38）", async () => {
    for (const visibility of ["public", "internal"]) expect((await backup(A, undefined, {}, { VISIBILITY: visibility })).code).toBe(17);
    expect((await backup(A, undefined, {}, { NO_LOGIN: "1" })).code).toBe(10);
    expect((await backup(A, undefined, {}, { NO_PUSH: "1" })).code).toBe(11);
    expect([await prs(), await git("branch --format='%(refname:short)'")]).toEqual([[], "main"]);
    await sh("rm -rf origin.git && git init -q --bare -b main origin.git");
    expect((await backup(A, undefined)).code).toBe(19);
    expect([await prs(), await git("branch --format='%(refname:short)'")]).toEqual([[], ""]);
  });
});
