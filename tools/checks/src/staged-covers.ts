/**
 * 詳細設計書の `covers:` の決まり（#1607。決まりは docs/nd-factory/README.md の「機能の一覧」）と、commit の前の検査。
 *
 *     node tools/checks/src/staged-covers.ts
 *
 * フックの起点（.githooks/pre-commit）が git commit のたびに起動する。ステージした詳細設計書（docs/nd-factory/detail/*.md）と、
 * 断片に分けた詳細設計書の断片（docs/nd-factory/fragments/detail/<文書>/*.md。covers は先頭の断片にある。#1838）を index の内容のまま読み、`covers:` に受け持たないもの（テスト・README・文書など）のパスがあれば、消す行を出して止める。
 * 受け持たないものの判定は、文書の検査（tools/test/nd-factory-docs.test.ts）と同じ `NOT_COVERED` を使う。
 *
 * 終了コード: 0 書いてはいけないパスが無い（commit を続ける）、1 ある・ステージした内容を読めない（commit を止める）
 */

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 詳細設計書が受け持たないもの: テスト・README・文書・課題の記録・ロックファイル。`covers:` に書かない */
export const NOT_COVERED = /(^|\/)(test|e2e)\/|\.test\.tsx?$|(^|\/)README\.md$|^(docs|issues)\/|(^|\/)package-lock\.json$/;

/** `covers:` に受け持たないもののパスを書いたときの、決まりと直し方 */
export const NOT_COVERED_FIX = "テスト・README・文書は covers に書かない（受け持ちの検査の対象の外）。この行を消す";

/** 詳細設計書と、その断片の置き場（リポジトリの根からの相対） */
const DETAIL_GLOBS = ["docs/nd-factory/detail/*.md", "docs/nd-factory/fragments/detail/*/*.md"];

/**
 * 詳細設計書の先頭の `covers:` の並び。先頭の設定が無い・並びでないときは空。
 * フックは `npm ci` の前の作業場所でも動くので、依存（yaml）を読まずに、詳細設計書が使う 1 行に 1 つの並びの形だけを読む。
 * yaml で読んだ値と同じになることは tools/test/nd-factory-docs.test.ts が確かめる
 */
export function coversIn(text: string): string[] {
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
  const block = /^covers:[ \t]*\n((?:[ \t]+-.*(?:\n|$))*)/m.exec(front)?.[1] ?? "";
  return [...block.matchAll(/^[ \t]+-[ \t]+(?:"([^"]*)"|'([^']*)'|(.*?))[ \t]*$/gm)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

/** `covers:` の glob のうち、受け持たないもののパスを、行の番号（1 から）と行の文とともに返す */
function misplacedCovers(text: string): { line: number; glob: string; text: string }[] {
  const lines = text.split("\n");
  return coversIn(text)
    .filter((glob) => NOT_COVERED.test(glob))
    .map((glob) => {
      const index = lines.findIndex((line) => /^\s*-\s/.test(line) && line.includes(glob));
      return { line: index + 1, glob, text: lines[index] ?? glob };
    });
}

/** 1 本の詳細設計書の、消す行の報告（`<パス>:<行>: <行の文>`）。無ければ空 */
export function coversFindings(path: string, text: string): string[] {
  return misplacedCovers(text).map(({ line, text: body }) => `${path}:${line}: ${body.trim()}`);
}

/** git を打って標準出力を返す。失敗したら null */
function git(args: readonly string[]): string | null {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}

function main(): number {
  // 追加・変更・型の変更の詳細設計書（削除は見ない）
  const listed = git(["diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=AMT", "--", ...DETAIL_GLOBS.map((glob) => `:(glob)${glob}`)]);
  if (listed === null) {
    console.error("staged-covers: ステージした変更を読めない");
    return 1;
  }
  const findings: string[] = [];
  for (const path of listed.split("\0").filter((name) => name !== "")) {
    const text = git(["show", `:${path}`]);
    if (text === null) {
      console.error(`staged-covers: ステージした内容を読めない: ${path}`);
      return 1;
    }
    findings.push(...coversFindings(path, text));
  }
  if (findings.length === 0) return 0;
  console.error(`staged-covers: 詳細設計書の covers に、受け持たないもののパスがあるので commit を止めた。${NOT_COVERED_FIX}。消したらステージし直す`);
  for (const finding of findings) console.error(`  ${finding}`);
  return 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
