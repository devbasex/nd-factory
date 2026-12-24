import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assembledOf } from "../checks/src/assembled-docs.ts";

// nd-factory の UI を指す語は「フロント」にした（#1508。言い換え方は用語集の「フロント」）。
// 「画面」を残すファイルは docs/nd-factory/screen-word.json に、残した行の数の上限と理由とともに並べ、新しく増えた分をここで落とす

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LIST = "docs/nd-factory/screen-word.json";
const WORD = "画面";

type Listed = { lines: number; reasons: string[] };
type ScreenWordList = { reasons: Record<string, string>; files: Record<string, Listed> };

/** 一覧より多く「画面」を書いたファイルを「パス: 今の行数 > 上限」の形で返す。一覧に無いファイルの上限は 0 */
function overListed(counts: Readonly<Record<string, number>>, files: Readonly<Record<string, Listed>>): string[] {
  return Object.entries(counts)
    .filter(([path, lines]) => lines > (files[path]?.lines ?? 0))
    .map(([path, lines]) => `${path}: ${lines} > ${files[path]?.lines ?? 0}`);
}

/** `git grep -z --count` の出力（`パス\0行数` の並び）を読む */
function grepCounts(output: string): [path: string, lines: number][] {
  return output
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [path = "", lines] = line.split("\0");
      return [path, Number(lines)];
    });
}

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/**
 * ファイルごとの、語を含む行の数。まとめの文書は次の組み立てまで古いことがあるので数えず、断片の行を、組み立てる文書の行として数える（#1825）。
 * 全部のファイルを 1 件ずつ読むと、機械が混んでいるときに時間切れになるので、git grep に数えさせる
 */
function trackedCounts(): Record<string, number> {
  const assembled = new Set(git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").map(assembledOf));
  const counts: Record<string, number> = {};
  for (const [path, lines] of grepCounts(git("grep", "--no-color", "-z", "--count", "--text", "--fixed-strings", "--untracked", "-e", WORD))) {
    if (assembled.has(path)) continue;
    const counted = assembledOf(path) ?? path;
    counts[counted] = (counts[counted] ?? 0) + lines;
  }
  return counts;
}

describe("「画面」の語を残す一覧（#1508）", () => {
  const list = JSON.parse(readFileSync(join(ROOT, LIST), "utf8")) as ScreenWordList;

  it("一覧に無いファイルと、上限より多くの行に「画面」を書いたファイルが無い。nd-factory の UI は「フロント」と書く", () => {
    expect(overListed(trackedCounts(), list.files)).toEqual([]);
  });

  it("一覧のどのファイルにも、決めた理由が 1 つ以上ある", () => {
    const unknown = Object.entries(list.files).filter(([, { reasons }]) => reasons.length === 0 || reasons.some((reason) => !(reason in list.reasons)));
    expect(unknown.map(([path]) => path)).toEqual([]);
  });

  it("増えた行と、一覧に無いファイルを見つける。減った分は落とさない", () => {
    const files = { "a.md": { lines: 2, reasons: ["pending"] }, "b.md": { lines: 1, reasons: ["physical"] } };
    expect(overListed({ "a.md": 3, "b.md": 1, "c.md": 1 }, files)).toEqual(["a.md: 3 > 2", "c.md: 1 > 0"]);
    expect(overListed({ "a.md": 1 }, files)).toEqual([]);
  });

  it("git grep の出力から、ファイルごとの行の数を読む", () => {
    expect(grepCounts("a.md\x002\n文書/b c.md\x0011\n")).toEqual([["a.md", 2], ["文書/b c.md", 11]]);
    expect(grepCounts("")).toEqual([]);
  });
});
