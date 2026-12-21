import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, matchesGlob, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { coversFindings, coversIn, NOT_COVERED, NOT_COVERED_FIX } from "../checks/src/staged-covers.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DOCS = join(ROOT, "docs", "nd-factory");
const DETAIL = join(DOCS, "detail");
const OPERATIONS = join(ROOT, "docs", "operations");

const details = readdirSync(DETAIL).filter((name) => name.endsWith(".md"));

function trackedFiles(): string[] {
  const listed = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return listed.split("\0").filter((path) => path !== "" && !NOT_COVERED.test(path) && existsSync(join(ROOT, path)));
}

function coversOf(name: string): string[] {
  return coversIn(readFileSync(join(DETAIL, name), "utf8"));
}

/** covers の glob に当たるか。記号の無い glob はパスそのものなので、文字列で比べる（全件を matchesGlob に通すと、混んだ CI で時間の上限を超える） */
function covered(path: string, glob: string): boolean {
  return /[*?[\]{}()!\\]/.test(glob) ? matchesGlob(path, glob) : path === glob;
}

/** コードの囲みを除いた本文 */
function proseOf(path: string): string {
  return readFileSync(path, "utf8").replace(/^```[\s\S]*?^```$/gm, "");
}

/** GitHub が見出しに付けるアンカー */
function anchorsOf(path: string): Set<string> {
  const anchors = new Set<string>();
  for (const [, heading = ""] of proseOf(path).matchAll(/^#{1,6} +(.+)$/gm)) {
    const base = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
      .replace(/ /g, "-");
    let slug = base;
    for (let n = 1; anchors.has(slug); n += 1) slug = `${base}-${n}`;
    anchors.add(slug);
  }
  return anchors;
}

/** 1 本の文書の大きさの目安（バイト）。超えたら主題ごとに分ける（README の「機能の一覧」） */
const SIZE_LIMIT = 64 * 1024;

/** 目安を超えたまま、分けるのを続きの Issue に回した文書。分けたら外す */
const OVERSIZED = ["detail/decisions.md", "detail/local-conversation.md", "detail/secrets.md"];

/** 文書の一式の、目安を超えた文書の名前（DOCS からの相対） */
function oversized(limit: number): string[] {
  const names = [...readdirSync(DOCS).filter((name) => name.endsWith(".md")), ...details.map((name) => `detail/${name}`)];
  return names.filter((name) => Buffer.byteLength(readFileSync(join(DOCS, name), "utf8")) > limit);
}

type Glossary = { terms: { deprecated?: string[] }[] };
type GlossarySettings = { source: string; check: { paths: string[]; banned: { words: string[]; paths: string[]; exclude: string[] } } };

/** 文の中の使わない語を「行: 語」で返す */
function bannedIn(text: string, words: readonly string[]): string[] {
  return text.split("\n").flatMap((line, i) => words.filter((word) => line.includes(word)).map((word) => `${i + 1}: ${word}`));
}

describe("文書の一式 docs/nd-factory/", () => {
  it("使わない語を、除外していない文書・新しいモック・フロントのコードに書かない", () => {
    const settings = JSON.parse(readFileSync(join(ROOT, ".ndf", "glossary.json"), "utf8")) as GlossarySettings;
    const glossary = JSON.parse(readFileSync(join(ROOT, settings.source), "utf8")) as Glossary;
    const { paths, banned } = settings.check;
    const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const files = listed.split("\0").filter((path) => path !== "" && existsSync(join(ROOT, path)) && !banned.exclude.some((glob) => matchesGlob(path, glob)));
    const found = [
      { globs: paths, words: glossary.terms.flatMap((term) => term.deprecated ?? []) },
      { globs: banned.paths, words: banned.words },
    ].flatMap(({ globs, words }) => {
      const targets = files.filter((path) => globs.some((glob) => matchesGlob(path, glob)));
      expect(words).not.toEqual([]);
      expect(targets).toContain("docs/nd-factory/mock/ui-v12/index.html");
      return targets.flatMap((path) => bannedIn(readFileSync(join(ROOT, path), "utf8"), words).map((hit) => `${path}:${hit}`));
    });
    expect(found).toEqual([]);
  });

  it("使わない語を、行の番号と一緒に見つける", () => {
    expect(bannedIn("セッションを始める\nスプリントを始める", ["スプリント", "レーン"])).toEqual(["2: スプリント"]);
  });

  it("Git の管理下のファイルが、ちょうど 1 本の詳細設計書の covers に当たる", () => {
    const covers = details.map((name) => ({ name, globs: coversOf(name) }));
    const wrong = trackedFiles().flatMap((path) => {
      const owners = covers.filter(({ globs }) => globs.some((glob) => covered(path, glob))).map(({ name }) => name);
      return owners.length === 1 ? [] : [`${path}: ${owners.join(", ") || "受け持ちが無い"}`];
    });
    expect(wrong).toEqual([]);
  });

  it("covers のどの glob も、今あるファイルに当たる", () => {
    const files = trackedFiles();
    const stale = details.flatMap((name) => {
      const globs = coversOf(name);
      if (globs.length === 0) return [`${name}: covers が無い`];
      // 受け持たないもののパスは、下の検査が直し方とともに落とす
      return globs.filter((glob) => !NOT_COVERED.test(glob) && !files.some((path) => covered(path, glob))).map((glob) => `${name}: ${glob}`);
    });
    expect(stale).toEqual([]);
  });

  it("covers にテスト・README・文書のパスを書かない", () => {
    const found = details.flatMap((name) => coversFindings(`docs/nd-factory/detail/${name}`, readFileSync(join(DETAIL, name), "utf8")));
    expect(found, NOT_COVERED_FIX).toEqual([]);
  });

  it("covers の読み方が、どの詳細設計書でも yaml で読んだ値と同じになる", () => {
    for (const name of details) {
      const text = readFileSync(join(DETAIL, name), "utf8");
      const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
      const covers = (parse(front ?? "") as { covers?: unknown } | null)?.covers;
      expect(coversIn(text), name).toEqual(Array.isArray(covers) ? covers.map(String) : []);
    }
    expect(coversIn(["---", "covers:", "  - a.ts", "  - 'b.ts'", '  - "c/**"', "other: 1", "---", ""].join("\n"))).toEqual(["a.ts", "b.ts", "c/**"]);
  });

  it("covers に書いたテスト・README・文書のパスを、行の番号と一緒に見つける", () => {
    const text = ['---', 'covers:', '  - "tools/checks/a.ts"', '  - "tools/test/a.test.ts"', '  - "apps/web/e2e/**"', '  - "apps/web/src/b.test.tsx"', '---', '# 見出し', ''].join("\n");
    expect(coversFindings("detail/x.md", text)).toEqual([
      'detail/x.md:4: - "tools/test/a.test.ts"',
      'detail/x.md:5: - "apps/web/e2e/**"',
      'detail/x.md:6: - "apps/web/src/b.test.tsx"',
    ]);
    expect(coversFindings("detail/x.md", ['---', 'covers:', '  - "tools/checks/**"', '---', ''].join("\n"))).toEqual([]);
    expect(NOT_COVERED_FIX).toContain("covers に書かない");
    expect(NOT_COVERED_FIX).toContain("消す");
  });

  it("README の機能の一覧が、すべての詳細設計書を 1 度ずつ指す", () => {
    const rows = [...readFileSync(join(DOCS, "README.md"), "utf8").matchAll(/^\| \d+ \|.*\(detail\/([^)]+)\) \|$/gm)].map((m) => m[1]);
    expect(rows.toSorted()).toEqual(details.toSorted());
  });

  it("目安の大きさを超えた文書を、分けるのを続きに回したものだけにする", () => {
    expect(oversized(SIZE_LIMIT).toSorted()).toEqual(OVERSIZED.toSorted());
  });

  it("目安を超えた文書を見つける", () => {
    expect(oversized(1)).toContain("detail/machines.md");
    expect(oversized(Number.MAX_SAFE_INTEGER)).toEqual([]);
  });

  it("一式と運用の文書の中の相対リンクが、あるファイルと見出しを指す", () => {
    const docs = [
      ...[...readdirSync(DOCS).filter((name) => name.endsWith(".md")), ...details.map((name) => `detail/${name}`)].map((name) => join(DOCS, name)),
      ...readdirSync(OPERATIONS).filter((name) => name.endsWith(".md")).map((name) => join(OPERATIONS, name)),
    ];
    // 見出しの一覧はファイルごとに 1 度だけ作る（リンクごとに読み直すと、文書が増えて時間の上限を超える）
    const anchorCache = new Map<string, Set<string>>();
    const anchorsCached = (path: string): Set<string> => {
      let anchors = anchorCache.get(path);
      if (anchors === undefined) {
        anchors = anchorsOf(path);
        anchorCache.set(path, anchors);
      }
      return anchors;
    };
    const broken = docs.flatMap((from) =>
      [...proseOf(from).matchAll(/\]\(([^)\s]+)\)/g)].flatMap(([, link = ""]) => {
        if (/^[a-z]+:/i.test(link)) return [];
        const [path = "", anchor] = decodeURIComponent(link).split("#");
        const to = path === "" ? from : resolve(dirname(from), path);
        const ok = existsSync(to) && (anchor === undefined || anchorsCached(to).has(anchor));
        return ok ? [] : [`${relative(ROOT, from)}: ${link}`];
      }),
    );
    expect(broken).toEqual([]);
  });
});
