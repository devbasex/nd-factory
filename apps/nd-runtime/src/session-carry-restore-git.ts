import { lstat, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { carryRef } from "@nd-factory/contracts/session-carry";
import { carryGitEnv, type CarryRepository, CarryRefused, type CarryWorktree, type Git, gitAt, worktreesOf } from "./session-carry-git.ts";
import { GITHUB_REMOTE } from "./statusline.ts";

// 再開用のコピーの束から、worktree・push していないブランチ・stash を戻す（docs/nd-factory/session-move.md の「Git の変更の運び方」）。
// 途中で落ちても、同じコピーでもう一度打てば同じ結果になる

const CARRIED_REFS = "refs/nd-carry";

export type RestoreRepositoryOptions = {
  /** 一覧のパスを、作業場所の絶対パスに直す。上のフォルダーを作り、置いてはならない所なら投げる */
  readonly place: (path: string) => Promise<string>;
  /** 受け取った束のファイル。束の無いリポジトリでは null */
  readonly bundle: string | null;
  /** clone の途中のものを置く、まだ無いパス。作業場所と同じボリュームに置く */
  readonly cloning: string;
};

/** HEAD・ステージした中身・作業中の中身を戻す。どの worktree も、ファイルの無い状態からも、一度戻した状態からも始められる */
async function restoreWorktree(git: Git, { branch, head, index, work }: CarryWorktree): Promise<void> {
  if (branch === null) await git(["update-ref", "--no-deref", "HEAD", head]);
  else {
    await git(["update-ref", `refs/heads/${branch}`, head]);
    await git(["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
  }
  // ファイルを作業中の中身にしてから、インデックスだけをステージした中身に置き換える
  await git(["read-tree", "--reset", "-u", work]);
  await git(["read-tree", index]);
  // 変更があると 1 で終わる
  await git.ask(["update-index", "-q", "--refresh"]);
}

const isMissing = async (path: string): Promise<boolean> => (await lstat(path).catch(() => null)) === null;

/** リポジトリ 1 つを戻す。clone が無ければ GitHub から取得する */
export async function restoreRepository(one: CarryRepository, { place, bundle, cloning }: RestoreRepositoryOptions): Promise<void> {
  const directory = await place(one.directory);
  if (await isMissing(join(directory, ".git"))) {
    await gitAt(dirname(directory), carryGitEnv())(["clone", "--quiet", "--", `https://github.com/${one.repository}.git`, cloning]);
    await rename(cloning, directory);
  }
  const git = gitAt(directory, carryGitEnv());
  if (GITHUB_REMOTE.exec((await git.ask(["config", "--get", "remote.origin.url"]))?.trim() ?? "")?.[1] !== one.repository) throw new CarryRefused("git", "作業場所に、別のリポジトリの clone がある");
  if (bundle !== null) {
    // 既定のブランチが書き換えられていると、土台が clone に無い
    if ((await git.ask(["cat-file", "-e", `${one.base}^{commit}`])) === null) await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", one.base]);
    await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", bundle, `+${CARRIED_REFS}/*:${CARRIED_REFS}/*`]);
  }

  await git(["worktree", "prune"]);
  const registered = new Set(worktreesOf(await git(["worktree", "list", "--porcelain", "-z"])).map(({ path }) => path));
  for (const worktree of one.worktrees) {
    // clone の中に置くものがあるので、clone を置いた後に作る
    const path = await place(worktree.path);
    if (!registered.has(path)) await git(["worktree", "add", "--quiet", "--no-checkout", "--detach", path, worktree.head]);
    await restoreWorktree(gitAt(path, carryGitEnv()), worktree);
  }
  for (const { name, commit } of one.branches) await git(["update-ref", `refs/heads/${name}`, commit]);
  const kept = new Set((await git.ask(["log", "--walk-reflogs", "--format=%H", "refs/stash"]))?.split("\n"));
  for (const { commit, message } of one.stashes.toReversed()) if (!kept.has(commit)) await git(["stash", "store", "--quiet", "--message", message, commit]);

  const carried = (await git(["for-each-ref", "--format=%(objectname)", CARRIED_REFS])).split("\n").filter((commit) => commit !== "");
  await git(["update-ref", "--stdin"], carried.map((commit) => `delete ${carryRef(commit)}\n`).join(""));
}
