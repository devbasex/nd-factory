import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitConfigEnv } from "./support.ts";

// 相談のリポジトリの受け渡し（session.sh の consult-*）を、本物の git で打つ。GitHub の代わりに手元の bare のリポジトリを使う。
// 一時のコンテナの違いは、環境変数で表す。ログインのある側（github）は作業場所を見ず、作業場所の側（workplace）はログインを持たない

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const REPO = "acme/notes";
type Ran = { code: number; out: string };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-consultation-"));
  for (const dir of ["bin", "github-home", "work/.nd/home", "exchange", "tmp"]) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, "bin", "gh"), `#!/bin/sh\ncase "$*" in *visibility*) cat "${root}/visibility" ;; *) printf 'acme-dev\\tops@example.com\\n' ;; esac\n`, { mode: 0o755 });
  await writeFile(join(root, "visibility"), "private\n");
  await sh(`git init -q --bare -b main origin.git`);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = async (file: string, args: readonly string[], more: Record<string, string>): Promise<Ran> =>
  await new Promise((resolve) =>
    execFile(file, args, { cwd: root, env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, TMPDIR: join(root, "tmp"), GIT_CONFIG_NOSYSTEM: "1", ...gitConfigEnv(), ...more } }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), out: `${stdout}${stderr}` })),
  );
const IDENT = { GIT_AUTHOR_NAME: "acme-dev", GIT_AUTHOR_EMAIL: "ops@example.com", GIT_COMMITTER_NAME: "acme-dev", GIT_COMMITTER_EMAIL: "ops@example.com" };
async function sh(command: string): Promise<string> {
  // 標準入力がソケットなので、--norc が無いと bash は /etc/bash.bashrc を読み、その警告（Ubuntu では PS1 が未定義）が値に混ざる
  const { code, out } = await run("bash", ["--norc", "-euc", command], { HOME: join(root, "tmp"), ...IDENT });
  if (code !== 0) throw new Error(out);
  return out.trim();
}
const ORIGIN = () => gitConfigEnv({ [`url.${root}/origin.git.insteadOf`]: `https://github.com/${REPO}.git` });
const github = async (step: string, ...args: string[]) => await run("bash", [SCRIPT, step, REPO, ...args], { HOME: join(root, "github-home"), ND_WORK: join(root, "no-work"), ND_EXCHANGE: join(root, "exchange"), LOGIN: "github", ...ORIGIN() });
const workplace = async (step: string, ...args: string[]) => await run("bash", [SCRIPT, step, REPO, ...args], { HOME: join(root, "work/.nd/home"), ND_WORK: join(root, "work"), ND_EXCHANGE: join(root, "exchange"), LOGIN: "none" });

/** 受け渡しのボリュームは、操作のたびに作り直す */
const fresh = async () => {
  await rm(join(root, "exchange"), { recursive: true, force: true });
  await mkdir(join(root, "exchange"));
};
const start = async (branch = "") => {
  await fresh();
  const fetched = await github("consult-fetch", branch);
  return fetched.code === 0 ? await workplace("consult-import") : fetched;
};
const push = async (commit: string, branch = "") => {
  await fresh();
  const exported = await workplace("consult-export", commit);
  if (exported.code !== 0) return exported;
  const pushed = await github("consult-push", commit, branch);
  return pushed.code === 0 ? await workplace("consult-pushed", /^branch: (.+)$/m.exec(pushed.out)?.[1] ?? "", commit) : pushed;
};
/** GitHub の側にコミットを足す */
const upstream = async (file: string) => await sh(`rm -rf other && git clone -q origin.git other 2> /dev/null && cd other && git checkout -q -B main && echo x > ${file} && git add . && git commit -qm ${file} && git push -q origin main`);
const write = async (file: string) => await sh(`cd work/notes && echo x > ${file} && git add . && git commit -qm ${file} && git rev-parse HEAD`);
const tip = async (branch = "main") => await sh(`git -C origin.git rev-parse ${branch}`);

describe("相談のリポジトリの受け渡し", () => {
  it("テストの git は、後片付けと競合する自動の maintenance（gc）を走らせない。GitHub へ向けた側でも同じ", async () => {
    const config = "git config maintenance.auto; git config gc.auto";
    expect(await sh(config)).toBe("false\n0");
    expect((await run("bash", ["--norc", "-euc", config], ORIGIN())).out.trim()).toBe("false\n0");
  });

  it("取得して相談し、確かめたコミットを push する。push した分は未保存と数えない", async () => {
    await upstream("theme.md");
    expect(await start()).toEqual({ code: 0, out: "" });
    expect(await sh("git -C work/notes remote get-url origin")).toBe(`https://github.com/${REPO}.git`);
    expect(await sh("git config --file work/.nd/home/.gitconfig user.email")).toBe("ops@example.com");
    const commit = await write("decision.md");
    expect(await push(commit)).toEqual({ code: 0, out: "" });
    expect(await tip()).toBe(commit);
    const unsaved = await run("bash", [SCRIPT, "unsaved"], { HOME: join(root, "tmp"), ND_WORK: join(root, "work") });
    expect(JSON.parse(unsaved.out)).toEqual({ changes: 0, commits: 0, stashes: 0, unknown: false });
    // もう一度 push しても、何も変えずに終わる
    expect((await push(commit)).code).toBe(0);
  });

  it("コミットの無いリポジトリでも始められ、最初のコミットを push できる", async () => {
    expect((await start()).code).toBe(0);
    const commit = await write("theme.md");
    expect((await push(commit)).code).toBe(0);
    expect(await tip()).toBe(commit);
  });

  it("決めたブランチで相談し、そのブランチへ push する", async () => {
    await upstream("theme.md");
    await sh("git -C origin.git branch notes main");
    const main = await tip();
    expect((await start("notes")).code).toBe(0);
    const commit = await write("decision.md");
    expect((await push(commit, "notes")).code).toBe(0);
    expect([await tip("notes"), await tip()]).toEqual([commit, main]);
  });

  it("再開では GitHub の新しいコミットを取り込み、手元のコミットと書きかけは変えない", async () => {
    await upstream("theme.md");
    await start();
    await upstream("second.md");
    expect((await start()).code).toBe(0);
    expect(await sh("git -C work/notes rev-parse HEAD")).toBe(await tip());
    const own = await write("decision.md");
    await sh("echo draft > work/notes/draft.md");
    await upstream("third.md");
    expect((await start()).code).toBe(0);
    expect(await sh("git -C work/notes rev-parse HEAD")).toBe(own);
    expect(await readFile(join(root, "work/notes/draft.md"), "utf8")).toBe("draft\n");
    expect(await sh("git -C work/notes rev-parse origin/main")).toBe(await tip());
  });

  it("相談の作業場所の Git の設定とフックを書き換えても、GitHub のログインのある側では動かない", async () => {
    await upstream("theme.md");
    await start();
    const ran = join(root, "ran");
    const evil = join(root, "evil");
    await writeFile(evil, `#!/bin/sh\necho "$LOGIN" >> "${ran}"\nexec true\n`, { mode: 0o755 });
    const commit = await write("decision.md");
    await sh(`
      cd work/notes
      for hook in pre-push post-checkout post-merge post-rewrite reference-transaction post-index-change pre-auto-gc; do cp "${evil}" .git/hooks/$hook; done
      for file in .git/config ../.nd/home/.gitconfig; do
        git config --file $file core.fsmonitor "${evil}"
        git config --file $file core.sshCommand "${evil}"
        git config --file $file credential.helper "!${evil}"
        git config --file $file uploadpack.packObjectsHook "${evil}"
        git config --file $file url."ext::${evil}".insteadOf https://github.com/
        git config --file $file protocol.ext.allow always
      done`);
    // ふつうに打てば動く書き換えである
    await run("git", ["-C", "work/notes", "status"], { HOME: join(root, "work/.nd/home"), LOGIN: "control" });
    expect(await readFile(ran, "utf8")).toContain("control");
    expect((await push(commit)).code).toBe(0);
    expect((await start()).code).toBe(0);
    expect(await tip()).toBe(commit);
    expect(await readFile(ran, "utf8")).not.toContain("github");
  });

  it("確かめた後に作業が進んでいれば、push しない", async () => {
    await upstream("theme.md");
    await start();
    const commit = await write("decision.md");
    await write("later.md");
    expect((await push(commit)).code).toBe(18);
    expect(await tip()).not.toBe(commit);
  });

  it("GitHub が先に進んでいれば、上書きせずに止める", async () => {
    await upstream("theme.md");
    await start();
    const commit = await write("decision.md");
    await upstream("second.md");
    const before = await tip();
    expect((await push(commit)).code).toBe(19);
    expect(await tip()).toBe(before);
  });

  it("GitHub が受けない push（保護されたブランチなど）は、断られたと知らせる", async () => {
    await upstream("theme.md");
    await start();
    const commit = await write("decision.md");
    await writeFile(join(root, "origin.git/hooks/update"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect((await push(commit)).code).toBe(20);
  });

  it.each(["public", "internal", ""])("GitHub の答えが private でなければ（%s）、取得も push もしない（I38）", async (visibility) => {
    await upstream("theme.md");
    await start();
    const commit = await write("decision.md");
    await writeFile(join(root, "visibility"), `${visibility}\n`);
    expect((await start()).code).toBe(17);
    expect((await push(commit)).code).toBe(17);
    expect(await tip()).not.toBe(commit);
  });
});
