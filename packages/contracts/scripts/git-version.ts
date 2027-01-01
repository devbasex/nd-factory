import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dateVersion, displayVersion } from "../src/version.ts";

// バージョンを Git の履歴から決める（docs/nd-factory/detail/repository.md の「バージョン」）。組み立てのときだけ使う。
// 直に打つと、コミット（省くと HEAD）のサービスのバージョンを出す: npm run -s service-version -- origin/main

const COMMIT_DIGITS = 12;

/** 反映の準備の段が取った dev の番号（`12.21.1-dev.5`）を、束ねと合成に渡す環境変数。無いか空なら、年月日の番号にする */
export const RELEASE_NUMBER_ENV = "ND_RELEASE_NUMBER";

const git = (root: string, args: readonly string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

// 反映のパイプラインの準備の段が受け取るソースには .git が無い。package.json の repository（公開のリポジトリ）から、そのコミットまでの履歴を取る。
// 手元のファイルには触れない
function ensureHistory(root: string): void {
  if (existsSync(join(root, ".git"))) return;
  const commit = process.env["CODEBUILD_RESOLVED_SOURCE_VERSION"];
  if (!commit) throw new Error("Git の履歴が無いので、バージョンを決められない（git clone した場所で打つ）");
  const { repository } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { repository: string };
  git(root, ["init", "-q"]);
  git(root, ["fetch", "-q", "--no-tags", `https://github.com/${repository.replace(/^github:/, "")}.git`, commit]);
  git(root, ["reset", "-q", commit]);
}

export type CommitVersion = { readonly commit: string; readonly version: string };

/** 配布物のもとの履歴。`commits` のうち最も新しいバージョンが、その配布物のバージョンになる */
export type SourceHistory = {
  readonly commits: readonly CommitVersion[];
  /** 束ねた元のファイルとフォルダー（リポジトリの根からのパス） */
  readonly paths: readonly string[];
  /** 束ねた依存と束ねる道具の、package-lock.json の行に当たる正規表現（POSIX） */
  readonly lockPattern: string;
};

/**
 * ref から最初の親だけを辿った、paths を変えたコミット（新しい順）と、その比べる値のバージョン。
 * 時刻はコミットの時刻の分で、前のものと同じ分か戻っていれば、前の次の分にする。どのコミットも、前のものより必ず新しくなる。
 * changed を渡すと、その正規表現（POSIX）に当たる行を変えたコミットだけにする
 */
export function commitVersions(root: string, paths: readonly string[] = [], ref = "HEAD", changed?: string): CommitVersion[] {
  ensureHistory(root);
  let last = 0;
  return git(root, ["log", "--first-parent", "--reverse", "--format=%H %ct", ...(changed === undefined ? [] : [`-G${changed}`]), ref, "--", ...paths])
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [commit = "", seconds] = line.split(" ");
      last = Math.max(Math.floor(Number(seconds) / 60), last + 1);
      return { commit, version: dateVersion(last) };
    })
    .reverse();
}

/** サービス（フロントと API）のバージョンとコミットの番号。number（取った dev の番号）があれば `12.21.1-dev.5+0123456789ab`、無ければ `2026.12.16-2230+0123456789ab` の形 */
export function serviceVersion(root: string, ref = "HEAD", number?: string): string {
  const [newest] = commitVersions(root, [], ref);
  if (newest === undefined) throw new Error(`コミットが無いので、バージョンを決められない（${ref}）`);
  return `${number || displayVersion(newest.version)}+${newest.commit.slice(0, COMMIT_DIGITS)}`;
}

if (import.meta.main) console.log(serviceVersion(fileURLToPath(new URL("../../../", import.meta.url)), process.argv[2]));
