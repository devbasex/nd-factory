import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { SETTINGS_BACKUP_PATHS, writeSettingsBackup } from "@nd-factory/contracts/settings-backup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitConfigEnv } from "./support.ts";

// 設定の控えの書き出し（session.sh の settings-backup）を、本物の git で打つ（docs/nd-factory/detail/settings-backup.md の「控えの書き出し」。#2130）。
// GitHub の代わりに手元の bare のリポジトリと、Pull Request を prs.json に持ち、マージを本物の git で行う偽の gh を使う

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const REPO = "acme/ndf-home";
const A = "01890a5d-ac96-474b-8cce-00000000000a";
const B = "01890a5d-ac96-474b-8cce-00000000000b";
const PATHS = Object.values(SETTINGS_BACKUP_PATHS);

const GH = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const root = process.env.ROOT, args = process.argv.slice(2), line = args.join(" ");
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const prs = JSON.parse(fs.readFileSync(root + "/prs.json", "utf8"));
const save = () => fs.writeFileSync(root + "/prs.json", JSON.stringify(prs));
const out = (value) => process.stdout.write(execFileSync("jq", ["-r", opt("--jq")], { input: JSON.stringify(value) }));
const fail = (text) => { console.error(text); process.exit(1); };
if (line.startsWith("auth token")) process.exit(process.env.NO_LOGIN ? 1 : 0);
else if (line.startsWith("api user")) out({ id: 7, login: "acme-dev", name: null });
else if (line.startsWith("api repos/")) out({ permissions: { push: !process.env.NO_PUSH }, visibility: process.env.VISIBILITY ?? "private" });
else if (line.startsWith("pr list")) out(prs.filter((p) => p.state === "OPEN" && p.headRefName === opt("--head") && p.baseRefName === opt("--base")));
else if (line.startsWith("pr create")) {
  const number = 41 + prs.length;
  prs.push({ number, state: "OPEN", headRefName: opt("--head"), baseRefName: opt("--base"), isCrossRepository: false, title: opt("--title"), body: opt("--body") });
  save();
  console.log("https://github.com/" + opt("--repo") + "/pull/" + number);
} else if (line.startsWith("pr merge")) {
  if (process.env.BEFORE_MERGE) execFileSync("bash", ["-euc", process.env.BEFORE_MERGE], { cwd: root });
  if (process.env.NO_MERGE) fail("the base branch policy prohibits the merge");
  const pr = prs.find((p) => String(p.number) === args[2]);
  const git = (...a) => execFileSync("git", ["-C", root + "/origin.git", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const head = git("rev-parse", pr.headRefName);
  if (head !== opt("--match-head-commit")) fail("head branch was modified");
  let tree;
  try { tree = git("merge-tree", "--write-tree", "main", head); } catch { fail("Pull request is not mergeable: the merge commit cannot be cleanly created."); }
  git("update-ref", "refs/heads/main", git("-c", "user.name=x", "-c", "user.email=ops@example.com", "commit-tree", tree, "-p", "main", "-p", head, "-m", "merge"));
  pr.state = "MERGED";
  save();
} else process.exit(9);
`;

let root: string;
const run = async (file: string, args: readonly string[], more: Record<string, string> = {}, input = ""): Promise<{ code: number; out: string; err: string }> =>
  await new Promise((resolve) => {
    const child = execFile(file, args, { cwd: root, env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, HOME: join(root, "home"), TMPDIR: join(root, "tmp"), GIT_CONFIG_NOSYSTEM: "1", ...gitConfigEnv(), ROOT: root, ...more } }, (error, out, err) => resolve({ code: error === null ? 0 : Number(error.code), out, err }));
    // 標準入力を読まずに終わるコマンドでは、書き込みが EPIPE になる。成否は終了コードで見る
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
const IDENT = { GIT_AUTHOR_NAME: "acme-dev", GIT_AUTHOR_EMAIL: "ops@example.com", GIT_COMMITTER_NAME: "acme-dev", GIT_COMMITTER_EMAIL: "ops@example.com" };
async function sh(command: string): Promise<string> {
  const { code, out, err } = await run("bash", ["--norc", "-euc", command], IDENT);
  if (code !== 0) throw new Error(err);
  return out.trim();
}
const git = async (args: string): Promise<string> => await sh(`git -C origin.git ${args}`);
/** 人が GitHub の側のブランチを直す */
const upstream = async (command: string, branch = "main"): Promise<string> => await sh(`rm -rf other && git clone -q -b ${branch} origin.git other 2> /dev/null; cd other && ${command} && git add -A && git commit -qm x && git push -q origin ${branch}`);
const prs = async (): Promise<Record<string, unknown>[]> => JSON.parse(await readFile(join(root, "prs.json"), "utf8")) as Record<string, unknown>[];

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
  const origin = gitConfigEnv({ [`url.${root}/origin.git.insteadOf`]: `https://github.com/${REPO}.git` });
  const { code, out, err } = await run("bash", [SCRIPT, "settings-backup", REPO, branchOf(server), commit ?? ""], { ...origin, ...more }, JSON.stringify({ files: filesOf(server, settings) }));
  return { code, err, answer: code === 0 ? (JSON.parse(out.trim().split("\n").at(-1) ?? "") as Answer) : null };
};
const itemsOn = async (ref: string, file: "ndf_user" | "account"): Promise<unknown> => (JSON.parse(await git(`show ${ref}:${SETTINGS_BACKUP_PATHS[file]}`)) as { items: unknown }).items;
const REPAIRS = (value: string) => [{ key: "run.repairs", value }];
const THEME = (value: string) => [{ key: "color_theme", value }];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-settings-backup-"));
  for (const dir of ["bin", "home", "tmp"]) await mkdir(join(root, dir));
  await writeFile(join(root, "bin", "gh"), GH, { mode: 0o755 });
  await writeFile(join(root, "prs.json"), "[]");
  await sh("git init -q --bare -b main origin.git && git init -q -b main first && cd first && echo memo > memo.md && git add -A && git commit -qm x && git push -q ../origin.git main");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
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
    await run(join(root, "bin", "gh"), ["pr", "merge", "42", "--match-head-commit", await git(`rev-parse ${branchOf(B)}`)]);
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
    await run(join(root, "bin", "gh"), ["pr", "merge", "41", "--match-head-commit", await git(`rev-parse ${branchOf(A)}`)]);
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
