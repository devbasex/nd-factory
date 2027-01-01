/**
 * e2e と、ブラウザーの関数の結合テスト（#3819）を打つかを決めるスクリプト（#1779・#1824・#2031。設計は docs/nd-factory/detail/ci-e2e.md の「e2e に関わらない Pull Request」）。
 *
 *     node tools/checks/src/e2e-scope.ts <基点のコミット> <先端のコミット>
 *
 * 基点と先端の分岐点から先端までに変わったファイルを git で読み、`e2e=true` か `e2e=false` を 1 行出す。
 * 変わったファイルがどれも、e2e の読まない置き場（`OUTSIDE_E2E`。#1824）にあるか、コメントと空白だけの変更（#2031）のときだけ `e2e=false` にする。
 * 基点が空（定期・手動の実行）のときと、変わったファイルが 0 件のときは `e2e=true`。
 * 続けて `connector_browser=true` か `connector_browser=false` を 1 行出す。`CONNECTOR_BROWSER_PATHS` のファイルを、コメントと空白のほかも変えた Pull Request だけで true にする。
 * git が読めないときは終了コード 1 で落ち、CI のまとめのジョブ `e2e` が失敗にする。
 */

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isCommentOnly } from "./comment-only.ts";

/** git の 1 回の実行の結果。起動できなかったとき `status` は null */
export type GitResult = { status: number | null; stdout: string };

/** git を起動する関数。テストでは偽のものに差し替える */
export type GitRun = (args: readonly string[]) => GitResult;

/**
 * e2e（`apps/web` と `apps/browser-extension` の Playwright）が読まない置き場。`prefix` で始まり、`except` のどれでも始まらないパスを e2e の外とする。
 * ここに無い置き場は、e2e が読むか決められないので打つ側に倒す。e2e が読むのは `apps/web`・`apps/browser-extension`・それらが import する `packages/*` の src と生成物・
 * e2e がパスで読む `apps/api/src` と `apps/nd-runtime/src`・Playwright の設定が読む `tools/test/support`・ロックファイルと根の設定・`ci.yml` である
 */
export const OUTSIDE_E2E: readonly { prefix: string; except?: readonly string[]; why: string }[] = [
  { prefix: "docs/", why: "文書。文書から作る生成物は apps/web の下にあり、ヘルプに載せる文書は目次の検査（tools/test/help-catalog）が見る" },
  { prefix: "infra/", why: "CDK のスタック。apps・packages は infra を import しない" },
  { prefix: "apps/api/test/", why: "API の単体テスト" },
  { prefix: "apps/nd-runtime/test/", why: "nd ランタイムの単体テスト" },
  { prefix: "apps/web/test/", why: "フロントの単体テスト（e2e は apps/web/e2e）" },
  { prefix: "apps/browser-extension/test/", why: "拡張機能の単体テスト（e2e は apps/browser-extension/e2e）" },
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

/**
 * ブラウザーの関数の結合テスト（`apps/api/test/connector-browser.integration.test.ts`）に関わる置き場。このどれかで始まるパスの変更で打つ。
 * 結合テストは中継から Chromium までを通すので、中継のあるコネクタのモジュール全体を入れる。多くの機能が使う土台（`packages/core` など）は、単体テストに任せて入れない
 */
export const CONNECTOR_BROWSER_PATHS: readonly string[] = [
  "apps/api/src/modules/connectors/",
  // 関数の起点・関数を呼ぶ口・中継の起点
  "apps/api/src/entries/connector-",
  "apps/api/test/connector-browser.integration.test.ts",
  "apps/api/test/modules/connection-harness.ts",
  "apps/api/test/modules/connector-harness.ts",
  // playwright-core の版
  "apps/api/package.json",
  "packages/contracts/src/connector-login.ts",
  "packages/contracts/src/connectors.ts",
  "packages/contracts/src/rows/connectors.ts",
  // 打つ設定と、打つジョブ
  "vitest.integration.config.ts",
  ".github/workflows/ci.yml",
];

/** 変わったファイル。`before`・`after` は前後の中身の blob。中身だけの変更でない（足した・消した・名前か種別を変えた）ときは持たない */
export type Change = { path: string; blobs?: { before: string; after: string } };

/** 変わったファイルの並びから、e2e を打つかを決める。0 件は決められないので打つ */
export function needsE2e(git: GitRun, changes: readonly Change[]): boolean {
  return changes.length === 0 || !changes.every((change) => isOutsideE2e(change.path) || hasOnlyCommentChange(git, change));
}

/** コメントと空白だけの変更か。中身を読めなければ false */
function hasOnlyCommentChange(git: GitRun, { path, blobs }: Change): boolean {
  if (blobs === undefined) return false;
  const before = git(["cat-file", "blob", blobs.before]);
  const after = git(["cat-file", "blob", blobs.after]);
  return before.status === 0 && after.status === 0 && isCommentOnly(path, before.stdout, after.stdout);
}

/** 差を読む git の出力を返す。git が失敗したら例外 */
function diffOutput(git: GitRun, options: readonly string[], base: string, head: string): string {
  const got = git(["diff", ...options, "-z", `${base}...${head}`]);
  if (got.status !== 0) throw new Error(`git diff が終了コード ${String(got.status)} で失敗した（${base}...${head}）`);
  return got.stdout;
}

/** 基点と先端の分岐点から先端までに変わったファイルを返す。git が失敗したら例外 */
export function changedFiles(git: GitRun, base: string, head: string): string[] {
  return diffOutput(git, ["--name-only"], base, head)
    .split("\0")
    .filter((path) => path !== "");
}

/**
 * 変わったファイルを、前後の中身の blob と合わせて返す。名前の変更は、消したファイルと足したファイルに分ける。
 * 出力は `:<前の種別> <後の種別> <前の blob> <後の blob> <状態>` とパスの組が NUL 区切りで並ぶ
 */
export function changesOf(git: GitRun, base: string, head: string): Change[] {
  const fields = diffOutput(git, ["--raw", "--no-abbrev", "--no-renames"], base, head).split("\0");
  const changes: Change[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [oldMode, newMode, before = "", after = "", status] = (fields[at] ?? "").replace(/^:/, "").split(" ");
    const path = fields[at + 1] ?? "";
    changes.push(status === "M" && oldMode === newMode ? { path, blobs: { before, after } } : { path });
  }
  return changes;
}

/** `GITHUB_OUTPUT` に足す 1 行。基点が空なら git を読まずに打つ */
export function scopeLine(git: GitRun, base: string, head: string): string {
  const run = base === "" || needsE2e(git, changesOf(git, base, head));
  return `e2e=${String(run)}`;
}

/** `GITHUB_OUTPUT` に足す、ブラウザーの関数の結合テストの 1 行。基点が空（定期・手動）なら打たない */
export function connectorBrowserLine(git: GitRun, base: string, head: string): string {
  const run =
    base !== "" &&
    changesOf(git, base, head).some((change) => CONNECTOR_BROWSER_PATHS.some((prefix) => change.path.startsWith(prefix)) && !hasOnlyCommentChange(git, change));
  return `connector_browser=${String(run)}`;
}

/** 今のディレクトリで git を起動する */
export const runGit: GitRun = (args) => {
  const got = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: got.status, stdout: got.stdout ?? "" };
};

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [base = "", head = ""] = process.argv.slice(2);
  process.stdout.write(`${scopeLine(runGit, base, head)}\n${connectorBrowserLine(runGit, base, head)}\n`);
}
