import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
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

/** 文の中で「画面」を含む行の数 */
function screenLines(text: string): number {
  return text.split("\n").filter((line) => line.includes(WORD)).length;
}

/** 一覧より多く「画面」を書いたファイルを「パス: 今の行数 > 上限」の形で返す。一覧に無いファイルの上限は 0 */
function overListed(counts: Readonly<Record<string, number>>, files: Readonly<Record<string, Listed>>): string[] {
  return Object.entries(counts)
    .filter(([path, lines]) => lines > (files[path]?.lines ?? 0))
    .map(([path, lines]) => `${path}: ${lines} > ${files[path]?.lines ?? 0}`);
}

/** ファイルごとの、語を含む行の数。まとめの文書は次の組み立てまで古いことがあるので数えず、断片の行を、組み立てる文書の行として数える（#1825） */
function trackedCounts(): Record<string, number> {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const counts: Record<string, number> = {};
  const paths = listed.split("\0");
  const assembled = new Set(paths.map(assembledOf));
  for (const path of paths) {
    if (assembled.has(path)) continue;
    const full = join(ROOT, path);
    if (path === "" || !existsSync(full) || !statSync(full).isFile()) continue;
    const lines = screenLines(readFileSync(full, "utf8"));
    const counted = assembledOf(path) ?? path;
    if (lines > 0) counts[counted] = (counts[counted] ?? 0) + lines;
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

  it("「画面」を含む行を数える", () => {
    expect(screenLines("フロントから送った\nスマートフォンの画面の幅\n画面と画面")).toBe(2);
  });
});
