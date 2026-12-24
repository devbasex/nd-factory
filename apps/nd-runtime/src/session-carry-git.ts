import { copyFile, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { type CarryManifest, type CarryOmitted, carryRef } from "@nd-factory/contracts/session-carry";
import { createCommandRunner } from "./command.ts";
import { GITHUB_REMOTE } from "./statusline.ts";

// 再開用のコピーに入れる Git の変更の束（docs/nd-factory/session-move.md の「Git の変更の運び方」）。
// 元のリポジトリは読むだけにする。コピーのための object・インデックス・ref は、元の object を参照する一時のリポジトリにだけ書く

export type CarryRepository = Extract<CarryManifest, { part: "first" }>["repositories"][number];
export type CarryWorktree = CarryRepository["worktrees"][number];

export const CARRY_REFUSALS = ["git", "records", "too_large", "invalid", "failed"] as const;
/** コピーを作れないか戻せない理由。invalid は、受け取ったコピーが壊れているか、決まりに合わない。文にファイルの名前とコマンドの出力を入れない（ログに仕事の中身を残さない） */
export class CarryRefused extends Error {
  readonly code: (typeof CARRY_REFUSALS)[number];
  constructor(code: CarryRefused["code"], message: string) {
    super(message);
    this.code = code;
  }
}

/** Git に渡す環境変数。リポジトリの設定が指すコマンド（フック・fsmonitor・フィルター）を動かさない */
export function carryGitEnv(config: readonly (readonly [string, string])[] = []): NodeJS.ProcessEnv {
  const all = [["safe.directory", "*"], ["core.fsmonitor", "false"], ["core.hooksPath", "/dev/null"], ["gc.auto", "0"], ...config] as const;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(all.length),
    ...Object.fromEntries(all.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])),
    // 一時のコミットの名義。利用者の名前とメールアドレスは使わない
    ...Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => [[`GIT_${who}_NAME`, "nd-factory"], [`GIT_${who}_EMAIL`, "carry@nd-factory.invalid"]])),
  };
}

export type Git = {
  /** 打って標準出力を返す。失敗は CarryRefused */
  (args: readonly string[], input?: string): Promise<string>;
  /** 失敗しうる問い合わせ。失敗したら null */
  ask(args: readonly string[]): Promise<string | null>;
};

export function gitAt(cwd: string, env: NodeJS.ProcessEnv): Git {
  const run = createCommandRunner("git", env);
  const call = async (args: readonly string[], input?: string): Promise<string> => {
    const result = await run(args, { cwd, ...(input === undefined ? {} : { input }) });
    if (result.code !== 0) throw new CarryRefused("git", `git ${args[0] ?? ""} が終了コード ${result.code} で失敗した`);
    return result.stdout;
  };
  const ask = async (args: readonly string[]): Promise<string | null> => {
    const result = await run(args, { cwd });
    return result.code === 0 ? result.stdout : null;
  };
  return Object.assign(call, { ask });
}

const zeroSplit = (text: string): string[] => text.split("\0").filter((one) => one !== "");

/** `path` が `folder` そのものか、その中にあるか */
export const isWithin = (path: string, folder: string): boolean => path === folder || path.startsWith(folder + sep);

/** `/work` の下で見つけた、運べるリポジトリ */
export type RepositoryPlace = {
  /** メインディレクトリの絶対パス */
  readonly directory: string;
  readonly repository: string;
  readonly base: string;
  /** 今あるメインディレクトリと worktree。`root` の外と、もう無いものは入れない */
  readonly worktrees: readonly { readonly path: string; readonly branch: string | null; readonly head: string }[];
};

/** `git worktree list --porcelain -z` を読む */
export function worktreesOf(text: string): { path: string; branch: string | null; head: string }[] {
  return text.split("\0\0").flatMap((block) => {
    const value = (name: string): string | undefined => block.split("\0").find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
    const [path, head] = [value("worktree"), value("HEAD")];
    return path === undefined || head === undefined ? [] : [{ path, head, branch: value("branch")?.replace(/^refs\/heads\//, "") ?? null }];
  });
}

/** `root` の下のリポジトリを探す。GitHub から取り直せないもの（リモートが無いなど）は `unsupported` に分ける */
export async function findRepositories(root: string): Promise<{ repositories: RepositoryPlace[]; unsupported: string[] }> {
  const prune = [["-path", join(root, ".nd")], ["-name", "node_modules"], ["-path", "*/.ndf/tmp"], ["-path", "*/.ndf/var"]].flatMap((test) => [...test, "-prune", "-o"]);
  const found = await createCommandRunner("find")([root, ...prune, "-name", ".git", "-type", "d", "-print0", "-prune"]);
  // 読めないフォルダーがあると 1 で終わる。そこにあるものは、リポジトリの外のファイルとして名前を出す
  const repositories: RepositoryPlace[] = [];
  const unsupported: string[] = [];
  for (const gitDir of zeroSplit(found.stdout).sort()) {
    const directory = gitDir.slice(0, -"/.git".length);
    const git = gitAt(directory, carryGitEnv());
    const repository = GITHUB_REMOTE.exec((await git.ask(["config", "--get", "remote.origin.url"]))?.trim() ?? "")?.[1];
    if (repository === undefined) {
      unsupported.push(directory);
      continue;
    }
    // 束の土台。無ければ束を開けないので、変更を落とさずに断る
    const base = (await git.ask(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"]))?.trim();
    if (base === undefined) throw new CarryRefused("git", "既定のブランチの先頭が分からないリポジトリがある");
    const worktrees = [];
    for (const one of worktreesOf(await git(["worktree", "list", "--porcelain", "-z"]))) {
      if (isWithin(one.path, root) && (await lstat(one.path).catch(() => null)) !== null) worktrees.push(one);
    }
    repositories.push({ directory, repository, base, worktrees });
  }
  return { repositories, unsupported };
}

// 途中の操作の印。Git が worktree ごとの置き場に作る
const INTERRUPTED_MARKS = new Set(["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer"]);

/** 追跡していないファイル。`path` は `root` からのパス */
export type UntrackedFile = { readonly path: string; readonly source: string; readonly bytes: number };
export type PackedRepository = { readonly entry: CarryRepository; readonly untracked: readonly UntrackedFile[]; readonly omitted: readonly CarryOmitted[] };

type PackRepositoryOptions = {
  readonly root: string;
  /** 一時のリポジトリを作る、空の置き場 */
  readonly scratch: string;
  /** 束を書くファイルと、一覧に書くそのパス */
  readonly bundle: { readonly file: string; readonly path: string };
  /** 引き継がないものの一覧で、このリポジトリの分に数えないフォルダー（ほかのリポジトリと worktree の絶対パス） */
  readonly apart: readonly string[];
  /** 束に入れない、追跡していないファイル（`root` からのパス） */
  readonly skip: ReadonlySet<string>;
};

/** リポジトリ 1 つの変更を束にする。運ぶコミットが無ければ束を作らず、`bundle` は null */
export async function packRepository(place: RepositoryPlace, { root, scratch, bundle, apart, skip }: PackRepositoryOptions): Promise<PackedRepository> {
  const original = gitAt(place.directory, carryGitEnv());
  const common = join(place.directory, ".git");
  const store = join(scratch, "store.git");
  await mkdir(scratch, { recursive: true });
  await gitAt(scratch, carryGitEnv())(["init", "--quiet", "--bare", store]);
  await writeFile(join(store, "objects", "info", "alternates"), `${join(common, "objects")}\n`);
  // 浅い clone は、履歴の切れ目も写さないと、無い親をたどって落ちる
  await copyFile(join(common, "shallow"), join(store, "shallow")).catch(ignoreMissing);
  const filters = zeroSplit((await original.ask(["config", "--name-only", "-z", "--get-regexp", String.raw`^filter\..*\.(clean|process|required)$`])) ?? "");
  const config = filters.map((name) => [name, name.endsWith(".required") ? "false" : ""] as const);

  const untracked: UntrackedFile[] = [];
  const omitted: CarryOmitted[] = [];

  const packWorktree = async (one: RepositoryPlace["worktrees"][number], number: number): Promise<CarryWorktree> => {
    if (/^0+$/.test(one.head)) throw new CarryRefused("git", "コミットの無いブランチの作業場所がある");
    const plain = gitAt(one.path, carryGitEnv());
    const gitDir = (await plain(["rev-parse", "--absolute-git-dir"])).replace(/\n$/, "");
    const index = join(scratch, `index-${number}`);
    await copyFile(join(gitDir, "index"), index).catch(ignoreMissing);
    const git = gitAt(one.path, { ...carryGitEnv(config), GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: join(store, "objects") });
    const path = relative(root, one.path);
    const headTree = (await git(["rev-parse", `${one.head}^{tree}`])).trim();
    const commit = async (tree: string): Promise<string> => (await git(["commit-tree", tree, "-p", one.head, "-m", "nd-carry"])).trim();

    const interrupted = (await readdir(gitDir)).some((name) => INTERRUPTED_MARKS.has(name)) || (await git(["ls-files", "--unmerged", "-z"])) !== "";
    // 衝突の途中のステージはコミットの形にできない。途中の操作は引き継がず、作業中の中身だけを運ぶ
    const indexTree = interrupted ? headTree : (await git(["write-tree"])).trim();
    const staged = indexTree === headTree ? one.head : await commit(indexTree);

    // サブモジュールの中の変更は、束に入らない
    if (/^160000 /m.test(await git(["ls-files", "--stage"]))) {
      for (const line of zeroSplit(await git(["status", "--porcelain=v2", "-z", "--untracked-files=no", "--ignore-submodules=none"]))) {
        const changed = /^1 \S+ S(?!\.\.\.)\S{3} (?:\S+ ){5}(.+)$/s.exec(line)?.[1];
        if (changed !== undefined) omitted.push({ path: join(path, changed), bytes: 0, reason: "unsupported" });
      }
    }

    // 中にある別のリポジトリと worktree は、末尾に「/」が付いて出る。`.gitignore` に当たるものは出ず、除外に挙げると git add が落ちる
    const excluded: string[] = [];
    for (const name of zeroSplit(await git(["ls-files", "--others", "--exclude-standard", "-z"]))) {
      if (name.endsWith("/")) {
        excluded.push(name.slice(0, -1));
        continue;
      }
      const source = join(one.path, name);
      // 文字にできない名前は見つからない。名前を挙げて外せないだけで、束には入る
      const info = await lstat(source).catch(() => null);
      if (info === null) continue;
      const file = { path: join(path, name), source, bytes: info.size };
      if (skip.has(file.path)) excluded.push(name);
      else untracked.push(file);
    }
    const specs = join(scratch, `paths-${number}`);
    await writeFile(specs, [":/", ...excluded.map((name) => `:(top,exclude,literal)${name}`)].map((spec) => `${spec}\0`).join(""));
    await git(["add", "--all", `--pathspec-from-file=${specs}`, "--pathspec-file-nul"]);
    const workTree = (await git(["write-tree"])).trim();
    const work = workTree === headTree ? one.head : workTree === indexTree ? staged : await commit(workTree);

    // `.gitignore` に当たるもの。`.ndf/` は別に運び、作り直せる置き場は名前を出さない
    for (const name of zeroSplit(await plain(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]))) {
      const inner = name.replace(/\/$/, "");
      const source = join(one.path, inner);
      if (isWithin(inner, ".ndf") || inner.split("/").some((segment) => REBUILT.has(segment)) || apart.some((folder) => folder !== one.path && (isWithin(folder, source) || isWithin(source, folder)))) continue;
      omitted.push({ path: join(path, inner), bytes: await sizeOf(source), reason: "ignored" });
    }
    return { path, branch: one.branch, head: one.head, index: staged, work, interrupted };
  };

  const worktrees: CarryWorktree[] = [];
  for (const [number, one] of place.worktrees.entries()) worktrees.push(await packWorktree(one, number));

  const unpushed = new Set((await original(["rev-list", "--branches", "--not", "--remotes"])).split("\n"));
  const branches = (await original(["for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"]))
    .split("\n")
    .flatMap((line) => (unpushed.has(line.slice(0, 40)) && line !== "" ? [{ name: line.slice(41), commit: line.slice(0, 40) }] : []));
  const hasStash = (await original.ask(["rev-parse", "--verify", "--quiet", "refs/stash"])) !== null;
  const stashes = hasStash ? zeroSplit(await original(["log", "--walk-reflogs", "-z", "--format=%H %gs", "refs/stash"])).map((line) => ({ commit: line.slice(0, 40), message: line.slice(41) })) : [];

  const bare = gitAt(store, carryGitEnv());
  const commits: string[] = [];
  for (const commit of new Set([...worktrees.flatMap(({ head, index, work }) => [head, index, work]), ...branches.map((one) => one.commit), ...stashes.map((one) => one.commit)])) {
    // 土台から届くコミットは、移した先の clone にある
    if ((await bare(["rev-list", "--max-count=1", commit, `^${place.base}`])) !== "") commits.push(commit);
  }
  if (commits.length > 0) {
    await bare(["update-ref", "--stdin"], commits.map((commit) => `create ${carryRef(commit)} ${commit}\n`).join(""));
    await bare(["bundle", "create", "--quiet", bundle.file, "--all", `^${place.base}`]);
  }
  return {
    entry: { directory: relative(root, place.directory), repository: place.repository, base: place.base, bundle: commits.length > 0 ? bundle.path : null, worktrees, branches, stashes },
    untracked,
    omitted,
  };
}

/** 入れ直すか作り直せるものの置き場と、NDF の worktree の置き場（worktree は 1 つずつ運ぶ）。引き継がないものの一覧に出さない */
const REBUILT = new Set([".worktrees", "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "dist", "build", "out", "target", "coverage", "test-results", "cdk.out", ".next", ".turbo", ".cache", ".DS_Store"]);

function ignoreMissing(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}

/** ファイルかフォルダーの中身の大きさの和。読めない所は数えない */
export async function sizeOf(path: string): Promise<number> {
  const info = await lstat(path).catch(() => null);
  if (info === null) return 0;
  if (!info.isDirectory()) return info.size;
  let sum = 0;
  for (const name of await readdir(path).catch(() => [])) if (name !== "node_modules") sum += await sizeOf(join(path, name));
  return sum;
}
