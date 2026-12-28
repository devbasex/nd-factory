import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// macOS の /bin/sh は、UTF-8 の言語の設定だと、波括弧の無い変数名の直後の全角の文字まで変数名と読み、未定義の変数で止まる（#3120）。
// Linux の sh と bash では再現しないので、動かさずに書き方を調べる

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** 利用者か開発者の Mac で動くシェルのスクリプト。コンテナの中だけで動くもの（apps/nd-runtime/session/ など）は入れない */
const MAC_SCRIPTS = ["apps/nd-runtime/setup/*.sh", "tools/checks/*.sh", ".githooks/*"];

const UNBRACED = /\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])\P{ASCII}/u;

const unbracedLines = (text: string): string[] => text.split("\n").flatMap((line, i) => (UNBRACED.test(line) ? [`${i + 1}: ${line.trim()}`] : []));

it("波括弧の無い変数の直後に ASCII でない文字が続く行だけを見つける", () => {
  expect(unbracedLines('echo "$ok です"\necho "（$platform）"\necho "（${platform}）"\necho "$1、"')).toEqual(['2: echo "（$platform）"', '4: echo "$1、"']);
});

it("Mac で動くシェルのスクリプトは、直後に ASCII でない文字が続く変数を ${名前} と書く（#3120）", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...MAC_SCRIPTS], { cwd: ROOT, encoding: "utf8" }).split("\0").filter((path) => path !== "");
  expect(files).toEqual(expect.arrayContaining(["apps/nd-runtime/setup/nd-setup.sh", "tools/checks/install-gitleaks.sh", "tools/checks/staged-leak-scan.sh"]));
  expect(files.flatMap((path) => unbracedLines(readFileSync(join(ROOT, path), "utf8")).map((line) => `${path}:${line}`))).toEqual([]);
});
