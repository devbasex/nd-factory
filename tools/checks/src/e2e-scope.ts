/**
 * e2e を打つかを決めるスクリプト（#1779。設計は docs/nd-factory/detail/ci.md の「文書だけの Pull Request」）。
 *
 *     node tools/checks/src/e2e-scope.ts <基点のコミット> <先端のコミット>
 *
 * 基点と先端の分岐点から先端までに変わったファイルを git で読み、`e2e=true` か `e2e=false` を 1 行出す。
 * 文書だけが変わったときだけ `e2e=false` にする。基点が空（push の実行）のときと、変わったファイルが 0 件のときは `e2e=true`。
 * git が読めないときは終了コード 1 で落ち、CI のまとめのジョブ `e2e` が失敗にする。
 */

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** git の 1 回の実行の結果。起動できなかったとき `status` は null */
export type GitResult = { status: number | null; stdout: string };

/** git を起動する関数。テストでは偽のものに差し替える */
export type GitRun = (args: readonly string[]) => GitResult;

/** e2e が読まない文書か（`docs/` の下か、Markdown のファイル） */
export function isDocument(path: string): boolean {
  return path.startsWith("docs/") || path.endsWith(".md");
}

/** 変わったファイルの並びから、e2e を打つかを決める。0 件は決められないので打つ */
export function needsE2e(paths: readonly string[]): boolean {
  return paths.length === 0 || !paths.every(isDocument);
}

/** 基点と先端の分岐点から先端までに変わったファイルを返す。git が失敗したら例外 */
export function changedFiles(git: GitRun, base: string, head: string): string[] {
  const got = git(["diff", "--name-only", "-z", `${base}...${head}`]);
  if (got.status !== 0) throw new Error(`git diff が終了コード ${String(got.status)} で失敗した（${base}...${head}）`);
  return got.stdout.split("\0").filter((path) => path !== "");
}

/** `GITHUB_OUTPUT` に足す 1 行。基点が空なら git を読まずに打つ */
export function scopeLine(git: GitRun, base: string, head: string): string {
  const run = base === "" || needsE2e(changedFiles(git, base, head));
  return `e2e=${String(run)}`;
}

/** 今のディレクトリで git を起動する */
export const runGit: GitRun = (args) => {
  const got = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: got.status, stdout: got.stdout ?? "" };
};

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [base = "", head = ""] = process.argv.slice(2);
  process.stdout.write(`${scopeLine(runGit, base, head)}\n`);
}
