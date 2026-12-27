import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { gitConfigEnv } from "../support.ts";
import { FAKE_GH } from "./fake-gh.ts";

// 設定の控えの書き出し（session.sh の settings-backup）を本物の git で打つための、ndf-home の代わり。
// GitHub の代わりに手元の bare のリポジトリと、Pull Request を prs.json に持ち、マージを本物の git で行う偽の gh を使う

const SCRIPT = join(import.meta.dirname, "../../session/session.sh");

type Ran = { readonly code: number; readonly stdout: string; readonly stderr: string };
const IDENT = { GIT_AUTHOR_NAME: "acme-dev", GIT_AUTHOR_EMAIL: "ops@example.com", GIT_COMMITTER_NAME: "acme-dev", GIT_COMMITTER_EMAIL: "ops@example.com" };

/** memo.md だけを持つ ndf-home（repository は GitHub での名前）を作る */
export async function createBackupRepository(repository: string) {
  const root = await mkdtemp(join(tmpdir(), "nd-settings-backup-"));
  const run = async (file: string, args: readonly string[], more: Record<string, string> = {}, input = ""): Promise<Ran> =>
    await new Promise((resolve) => {
      const child = execFile(file, args, { cwd: root, env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, HOME: join(root, "home"), TMPDIR: join(root, "tmp"), GIT_CONFIG_NOSYSTEM: "1", ...gitConfigEnv(), ROOT: root, ...more } }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), stdout, stderr }));
      // 標準入力を読まずに終わるコマンドでは、書き込みが EPIPE になる。成否は終了コードで見る
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    });
  const sh = async (command: string): Promise<string> => {
    const { code, stdout, stderr } = await run("bash", ["--norc", "-euc", command], IDENT);
    if (code !== 0) throw new Error(stderr);
    return stdout.trim();
  };
  for (const dir of ["bin", "home", "tmp"]) await mkdir(join(root, dir));
  await writeFile(join(root, "bin", "gh"), FAKE_GH, { mode: 0o755 });
  await writeFile(join(root, "prs.json"), "[]");
  await sh("git init -q --bare -b main origin.git && git init -q -b main first && cd first && echo memo > memo.md && git add -A && git commit -qm x && git push -q ../origin.git main");
  return {
    sh,
    git: async (args: string): Promise<string> => await sh(`git -C origin.git ${args}`),
    /** 人が GitHub の側のブランチを直す */
    upstream: async (command: string, branch = "main"): Promise<string> => await sh(`rm -rf other && git clone -q -b ${branch} origin.git other 2> /dev/null; cd other && ${command} && git add -A && git commit -qm x && git push -q origin ${branch}`),
    prs: async (): Promise<Record<string, unknown>[]> => JSON.parse(await readFile(join(root, "prs.json"), "utf8")) as Record<string, unknown>[],
    /** 人が Pull Request をマージする */
    merge: async (number: number, head: string): Promise<Ran> => await run(join(root, "bin", "gh"), ["pr", "merge", String(number), "--match-head-commit", head]),
    /** コンテナの中で打つ session.sh。GitHub への clone と push は、手元のリポジトリへ向ける */
    session: async (args: readonly string[], input: string, more: Record<string, string> = {}): Promise<Ran> =>
      await run("bash", [SCRIPT, ...args], { ...gitConfigEnv({ [`url.${root}/origin.git.insteadOf`]: `https://github.com/${repository}.git` }), ...more }, input),
    remove: async (): Promise<void> => await rm(root, { recursive: true, force: true }),
  };
}
