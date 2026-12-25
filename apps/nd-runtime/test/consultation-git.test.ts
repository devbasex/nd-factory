import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitConfigEnv } from "./support.ts";

// 相談の作業場所の、push していない差分（session.sh の consult-diff）を、本物の git で作る。GitHub の代わりに手元の bare のリポジトリを使う

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const REPO = "acme/notes";
type Ran = { code: number; out: string };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-consultation-"));
  for (const dir of ["bin", "work/.nd/home", "tmp"]) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, "bin", "gh"), `#!/bin/sh\nprintf 'acme-dev\\tops@example.com\\n'\n`, { mode: 0o755 });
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
  const { code, out } = await run("bash", ["--norc", "-euc", command], { HOME: join(root, "tmp"), ...IDENT, ...ORIGIN() });
  if (code !== 0) throw new Error(out);
  return out.trim();
}
const ORIGIN = () => gitConfigEnv({ [`url.${root}/origin.git.insteadOf`]: `https://github.com/${REPO}.git` });
const workplace = async (step: string, ...args: string[]) => await run("bash", [SCRIPT, step, REPO, ...args], { HOME: join(root, "work/.nd/home"), ND_WORK: join(root, "work"), ND_PROJECT: join(root, "none"), ...ORIGIN() });
const start = async () => await workplace("clone", "");
const push = async () => await sh("cd work/notes && git push -q origin HEAD:main 2>&1");
type Diff = { commit: string; base: string | null; behind: boolean; files: { path: string; change: string; patch: string | null; cut: boolean }[] } | null;
/** 相談の作業場所の、push していない差分 */
const diff = async (branch = ""): Promise<Diff> => {
  const { code, out } = await workplace("consult-diff", branch);
  if (code !== 0) throw new Error(out);
  return JSON.parse(out) as Diff;
};
/** GitHub の側にコミットを足す */
const upstream = async (file: string) => await sh(`rm -rf other && git clone -q origin.git other 2> /dev/null && cd other && git checkout -q -B main && echo x > ${file} && git add . && git commit -qm ${file} && git push -q origin main`);
const write = async (file: string) => await sh(`cd work/notes && echo x > ${file} && git add . && git commit -qm ${file} && git rev-parse HEAD`);
const tip = async (branch = "main") => await sh(`git -C origin.git rev-parse ${branch}`);

describe("相談の、push していない差分（#819）", () => {
  it("push していないコミットの差分を、足す所と消す所のまま出す。push した後は無い（#819）", async () => {
    await upstream("theme.md");
    await start();
    expect(await diff()).toBeNull();
    const base = await tip();
    await sh("cd work/notes && printf '# 問い合わせ\\n\\n- 請求から始める\\n' > theme.md && mkdir -p 'メモ' && printf 'a\\n' > 'メモ/調べたこと.md' && printf '\\0\\1' > figure.png && git add . && git commit -qm decide");
    const commit = await sh("git -C work/notes rev-parse HEAD");
    expect(await diff()).toEqual({
      commit,
      base,
      behind: false,
      files: [
        { path: "figure.png", change: "added", patch: null, cut: false },
        { path: "theme.md", change: "modified", patch: "@@ -1 +1,3 @@\n-x\n+# 問い合わせ\n+\n+- 請求から始める\n", cut: false },
        { path: "メモ/調べたこと.md", change: "added", patch: "@@ -0,0 +1 @@\n+a\n", cut: false },
      ],
    });
    await push();
    expect(await diff()).toBeNull();
  });

  it("コミットの無いリポジトリでは、空から足した差分を出し、元は無い（#819）", async () => {
    await start();
    const commit = await write("theme.md");
    expect(await diff()).toMatchObject({ commit, base: null, behind: false, files: [{ path: "theme.md", change: "added" }] });
  });

  it("作業場所の Git の設定と属性で、差分の見え方を変えられない（#819）", async () => {
    await upstream("theme.md");
    await start();
    await sh(`
      cd work/notes
      git config diff.external false
      git config diff.noprefix true
      git config core.quotePath true
      echo '*.md -diff' > .git/info/attributes
      printf 'hidden\\n' > decision.md && git add . && git commit -qm decide`);
    expect((await diff())?.files).toEqual([{ path: "decision.md", change: "added", patch: "@@ -0,0 +1 @@\n+hidden\n", cut: false }]);
  });

  it("GitHub が先へ進んだことを取り込むと、差分に出す", async () => {
    await upstream("theme.md");
    await start();
    const base = await tip();
    const commit = await write("decision.md");
    await upstream("second.md");
    await sh("cd work/notes && git fetch -q origin");
    expect(await diff()).toMatchObject({ commit, base, behind: true });
  });
});
