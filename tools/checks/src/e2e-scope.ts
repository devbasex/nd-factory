/**
 * e2e を打つかを決めるスクリプト（#1779・#1824。設計は docs/nd-factory/detail/ci.md の「e2e に関わらない Pull Request」）。
 *
 *     node tools/checks/src/e2e-scope.ts <基点のコミット> <先端のコミット>
 *
 * 基点と先端の分岐点から先端までに変わったファイルを git で読み、`e2e=true` か `e2e=false` を 1 行出す。
 * 変わったファイルがすべて e2e の読まない置き場（`OUTSIDE_E2E`）にあるときだけ `e2e=false` にする（#1824）。
 * 基点が空（push・定期・手動の実行）のときと、変わったファイルが 0 件のときは `e2e=true`。
 * git が読めないときは終了コード 1 で落ち、CI のまとめのジョブ `e2e` が失敗にする。
 */

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** git の 1 回の実行の結果。起動できなかったとき `status` は null */
export type GitResult = { status: number | null; stdout: string };

/** git を起動する関数。テストでは偽のものに差し替える */
export type GitRun = (args: readonly string[]) => GitResult;

/**
 * e2e（`apps/web` の Playwright）が読まない置き場。`prefix` で始まり、`except` のどれでも始まらないパスを e2e の外とする。
 * ここに無い置き場は、e2e が読むか決められないので打つ側に倒す。e2e が読むのは `apps/web`・それが import する `packages/*` の src と生成物・
 * e2e がパスで読む `apps/api/src` と `apps/nd-runtime/src`・Playwright の設定が読む `tools/test/support`・ロックファイルと根の設定・`ci.yml` である
 */
export const OUTSIDE_E2E: readonly { prefix: string; except?: readonly string[]; why: string }[] = [
  { prefix: "docs/", why: "文書。文書から作る生成物は apps/web の下にある" },
  { prefix: "infra/", why: "CDK のスタック。apps・packages は infra を import しない" },
  { prefix: "apps/api/test/", why: "API の単体テスト" },
  { prefix: "apps/nd-runtime/test/", why: "nd ランタイムの単体テスト" },
  { prefix: "apps/web/test/", why: "フロントの単体テスト（e2e は apps/web/e2e）" },
  { prefix: "packages/contracts/test/", why: "形の単体テスト" },
  { prefix: "packages/core/test/", why: "横断の部品の単体テスト" },
  { prefix: "tools/checks/", why: "検査のスクリプト" },
  { prefix: "tools/ref-check/", why: "参照の検査" },
  { prefix: "tools/docs-pages/", why: "文書の公開" },
  { prefix: "tools/mock-viewer/", why: "モックのビューアー" },
  { prefix: "tools/test/", except: ["tools/test/support/"], why: "検査の単体テスト。support は Playwright の設定の globalSetup が読む" },
  { prefix: ".github/workflows/", except: [".github/workflows/ci.yml"], why: "e2e を打たないワークフロー" },
  { prefix: ".github/renovate.json", why: "版上げの設定" },
  { prefix: ".github/zizmor.yml", why: "ワークフローの点検の設定" },
  { prefix: ".ndf/", why: "NDF の設定" },
  { prefix: ".claude/", why: "AI の Skill と設定" },
  { prefix: ".githooks/", why: "手元の commit の前の検査" },
  { prefix: ".gitleaks.toml", why: "漏れの検査の規則" },
  { prefix: ".dependency-cruiser.cjs", why: "依存の向きの検査" },
  { prefix: "knip.jsonc", why: "使っていないものの検査" },
  { prefix: "eslint.config.js", why: "書き方の検査" },
  { prefix: "vitest.config.ts", why: "単体テストの設定" },
  { prefix: "vitest.integration.config.ts", why: "結合のテストの設定" },
  { prefix: "LICENSE", why: "使用許諾" },
];

/** e2e が読まないファイルか（`OUTSIDE_E2E` の置き場か、Markdown のファイル） */
export function isOutsideE2e(path: string): boolean {
  if (path.endsWith(".md")) return true;
  return OUTSIDE_E2E.some(({ prefix, except = [] }) => path.startsWith(prefix) && !except.some((kept) => path.startsWith(kept)));
}

/** 変わったファイルの並びから、e2e を打つかを決める。0 件は決められないので打つ */
export function needsE2e(paths: readonly string[]): boolean {
  return paths.length === 0 || !paths.every(isOutsideE2e);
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
