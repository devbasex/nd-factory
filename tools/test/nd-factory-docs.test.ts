import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, matchesGlob, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { coversFindings, coversIn, NOT_COVERED, NOT_COVERED_FIX } from "../checks/src/staged-covers.ts";
import { fragmentsOf as readFragments, type Fragment } from "@nd-factory/contracts/docs-fragments";
import { indexFindings, indexRows, linkOf } from "./support/docs-index.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DOCS = join(ROOT, "docs", "nd-factory");
const DETAIL = join(DOCS, "detail");
const OPERATIONS = join(ROOT, "docs", "operations");

/** 用語集の文書。もとのデータから作り、Git で追わないので、無くても文書の一式にある */
const GLOSSARY = "glossary.md";

/** 引数 1 つの読み込みを、引数ごとに 1 度だけにする。テストごとに同じ文書を読み直すと、混んだ機械で時間の上限を超える */
function once<T>(read: (key: string) => T): (key: string) => T {
  const cache = new Map<string, { value: T }>();
  return (key) => {
    const kept = cache.get(key) ?? { value: read(key) };
    cache.set(key, kept);
    return kept.value;
  };
}

/** 文書（DOCS からの相対。拡張子なし）の断片 */
const fragmentsOf = once((document) => readFragments(DOCS, document));

/** `place`（DOCS からの相対）の直下の文書の名前。Git で追わないまとめの文書は、手元に無くても、断片の置き場があれば数える（#1914） */
function documentsIn(place: string): string[] {
  const fragments = join(DOCS, "fragments", place);
  const split = readdirSync(fragments, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && readdirSync(join(fragments, entry.name)).some((name) => name.endsWith(".md")))
    .map(({ name }) => `${name}.md`);
  return [...new Set([...readdirSync(join(DOCS, place)).filter((name) => name.endsWith(".md")), ...split])].toSorted();
}

const details = documentsIn("detail");
/** この階層の文書（用語集を除く） */
const tops = documentsIn("").filter((name) => name !== GLOSSARY);

function trackedFiles(): string[] {
  const listed = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return listed.split("\0").filter((path) => path !== "" && !NOT_COVERED.test(path) && existsSync(join(ROOT, path)));
}

/** 詳細設計書の covers。断片から組み立てる詳細設計書は、断片を読む（#1838） */
function coversOf(name: string): string[] {
  return coversIn(textOf(join(DETAIL, name)));
}

/** covers の glob に当たるか。記号の無い glob はパスそのものなので、文字列で比べる（全件を matchesGlob に通すと、混んだ CI で時間の上限を超える） */
function covered(path: string, glob: string): boolean {
  return /[*?[\]{}()!\\]/.test(glob) ? matchesGlob(path, glob) : path === glob;
}

/** 断片から組み立てる文書（DOCS からの相対。拡張子なし） */
const ASSEMBLED = ["README", "design", "mock/README"];

/** 文書の本文。断片から組み立てる文書は Git に無いので、断片を読む。用語集の文書は見出しを数えない */
const textOf = once((path) => {
  if (path === join(DOCS, GLOSSARY)) return "";
  const fragments = fragmentsOf(relative(DOCS, path).replace(/\.md$/, ""));
  return fragments.length === 0 ? readFileSync(path, "utf8") : fragments.map(({ text }) => text).join("\n");
});

/** コードの囲みを除いた本文 */
function proseOf(path: string): string {
  return textOf(path).replace(/^```[\s\S]*?^```$/gm, "");
}

/** GitHub が見出しに付けるアンカー */
const anchorsOf = once((path) => {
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
});

/** 1 本の文書の大きさの目安（バイト）。超えたら主題ごとに分ける（README の「機能の一覧」） */
const SIZE_LIMIT = 64 * 1024;

/** 目安を超えたまま、分けるのを続きの Issue に回した文書。分けたら外す */
const OVERSIZED = ["detail/decisions.md", "detail/local-conversation.md", "detail/secrets.md"];

/** 文書の一式の、目安を超えた文書の名前（DOCS からの相対） */
function oversized(limit: number): string[] {
  const names = [...tops, ...details.map((name) => `detail/${name}`)];
  return names.filter((name) => Buffer.byteLength(textOf(join(DOCS, name))) > limit);
}

type Glossary = { terms: { deprecated?: string[] }[] };
type GlossarySettings = { source: string; terms_dir: string; check: { paths: string[]; banned: { words: string[]; paths: string[]; exclude: string[] } } };

/** 用語集のもとのデータ（`source` と、1 語 1 ファイルの `terms_dir`）の語 */
function glossaryTerms(settings: GlossarySettings): Glossary["terms"] {
  const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
  const dir = join(ROOT, settings.terms_dir);
  const added = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
  return [...(read(join(ROOT, settings.source)) as Glossary).terms, ...added.map((name) => read(join(dir, name)) as Glossary["terms"][number])];
}

/** 索引の表に行の無い文書（DOCS からの相対）。`rows` は README の索引の行 */
function unlisted(rows: readonly Fragment[], documents: readonly string[]): string[] {
  const links = rows.map(linkOf);
  return documents.filter((path) => links.filter((link) => link === path).length !== 1);
}

/** 文の中の使わない語を「行: 語」で返す */
function bannedIn(text: string, words: readonly string[]): string[] {
  return text.split("\n").flatMap((line, i) => words.filter((word) => line.includes(word)).map((word) => `${i + 1}: ${word}`));
}

/** `globs` に当たり `exclude` に当たらないファイル（Git で追わない新しいものを含む）。`words` を渡すと、語のどれかを含むものだけにする。全ファイルを 1 つずつ照合して読むと、混んだ機械で時間の上限を超えるので、git に 1 回で絞らせる */
function filesIn(globs: readonly string[], exclude: readonly string[], words?: readonly string[]): string[] {
  const command = words === undefined ? ["ls-files", "--cached", "--others", "--exclude-standard"] : ["grep", "--untracked", "--no-color", "-a", "-l", "-F", ...words.flatMap((word) => ["-e", word])];
  const pathspecs = [...globs.map((glob) => `:(glob)${glob}`), ...exclude.map((glob) => `:(exclude,glob)${glob}`)];
  const { status, stdout, stderr } = spawnSync("git", [...command, "-z", "--", ...pathspecs], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  // git grep は、当たるファイルが無いと、何も出さずに 1 で終わる
  if (status !== 0 && !(words !== undefined && status === 1 && stderr === "")) throw new Error(`git ${command[0] ?? ""} が終了コード ${String(status)} で失敗した: ${stderr}`);
  return stdout.split("\0").filter((path) => path !== "");
}

describe("文書の一式 docs/nd-factory/", () => {
  it("使わない語を、除外していない文書・新しいモック・フロントのコードに書かない", () => {
    const settings = JSON.parse(readFileSync(join(ROOT, ".ndf", "glossary.json"), "utf8")) as GlossarySettings;
    const { paths, banned } = settings.check;
    const found = [
      { globs: paths, words: glossaryTerms(settings).flatMap((term) => term.deprecated ?? []) },
      { globs: banned.paths, words: banned.words },
    ].flatMap(({ globs, words }) => {
      expect(words).not.toEqual([]);
      expect(filesIn(globs, banned.exclude)).toContain("docs/nd-factory/mock/ui-v12/index.html");
      return filesIn(globs, banned.exclude, words).flatMap((path) => bannedIn(readFileSync(join(ROOT, path), "utf8"), words).map((hit) => `${path}:${hit}`));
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

  it("断片に分けた詳細設計書の covers を、まとめの文書でなく先頭の断片から読む（#1838）", () => {
    const split = details.filter((name) => fragmentsOf(`detail/${name.replace(/\.md$/, "")}`).length > 0);
    expect(split).toContain("machines.md");
    for (const name of split) {
      const [first] = fragmentsOf(`detail/${name.replace(/\.md$/, "")}`);
      expect(coversOf(name), name).toEqual(coversIn(first?.text ?? ""));
      expect(coversOf(name), name).not.toEqual([]);
    }
  });

  it("まとめの文書を Git で追わず、すべて .gitignore に入れる（#1914）", () => {
    const list = (...args: string[]) => execFileSync("git", [...args], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((path) => path !== "");
    const split = [...tops, ...details.map((name) => `detail/${name}`), "mock/README.md"].filter((name) => fragmentsOf(name.replace(/\.md$/, "")).length > 0);
    const built = [...split, GLOSSARY, "glossary/platform.md"].map((name) => `docs/nd-factory/${name}`).toSorted();
    expect(split).toContain("detail/machines.md");
    expect(list("ls-files", "--", ...built)).toEqual([]);
    expect(list("check-ignore", "--no-index", "--", ...built).toSorted()).toEqual(built);
  });

  it("covers にテスト・README・文書のパスを書かない", () => {
    const found = details.flatMap((name) => coversFindings(`docs/nd-factory/detail/${name}`, textOf(join(DETAIL, name))));
    expect(found, NOT_COVERED_FIX).toEqual([]);
  });

  it("covers の読み方が、どの詳細設計書でも yaml で読んだ値と同じになる", () => {
    for (const name of details) {
      const text = textOf(join(DETAIL, name));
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

  /** README の索引に載せる文書（DOCS からの相対）。README は索引を持つ側なので除く */
  const documents = [...tops.filter((name) => name !== "README.md"), GLOSSARY, ...details.map((name) => `detail/${name}`)];

  it("README の索引が、この階層の文書とすべての詳細設計書を 1 度ずつ指す", () => {
    expect(unlisted(indexRows(fragmentsOf("README")), documents)).toEqual([]);
  });

  it("モックの一覧が、すべてのモックの README.md を 1 度ずつ指す", () => {
    const mocks = readdirSync(join(DOCS, "mock"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
    expect(unlisted(indexRows(fragmentsOf("mock/README")), mocks.map(({ name }) => `${name}/README.md`))).toEqual([]);
  });

  it.each(ASSEMBLED)("%s の索引の表は、名前とリンクだけを持ち、リンクのパスの順に並ぶ", (document) => {
    const fragments = fragmentsOf(document);
    expect(indexRows(fragments)).not.toEqual([]);
    expect(indexFindings(fragments)).toEqual([]);
  });

  it("索引の表に戻した進み具合・承認の状態と、順の違う行を見つける", () => {
    const head = { name: "00300.md", text: "| 主題 | 文書 |\n| --- | --- |\n" };
    const row = (name: string, text: string): Fragment => ({ name, text: `${text}\n` });
    const finding = (text: string, name = "00400-a.md") => indexFindings([head, row(name, text)]);
    expect(finding("| 名前 | [a.md](a.md)・[mock/](mock/a/README.md) |")).toEqual([]);
    expect(finding("| 承認と通知 | [a.md](a.md) |")).toEqual([]);
    for (const text of [
      "| 名前（計測と段階はできた） | [a.md](a.md) |",
      "| 名前（設計の承認を受けた） | [a.md](a.md) |",
      "| 名前（承認待ちの設計） | [a.md](a.md) |",
      "| 名前（これから作る） | [a.md](a.md) |",
      "| 名前 | [a.md](a.md)。できた部分は [b.md](b.md) |",
      "| 名前 | [a.md](a.md) | 承認済み |",
    ]) {
      expect(finding(text), text).toEqual([expect.stringContaining("名前とリンクだけにする")]);
    }
    expect(finding("| 名前 | [b.md](detail/b.md#節) |")).toEqual([expect.stringContaining("00400-detail-b-節.md にする")]);
    expect(finding("| 名前 | [a.md](a.md) |", "00350-a.md")).toEqual([expect.stringContaining("00400-a.md にする")]);
    // 索引でない表の行は見ない
    expect(indexFindings([{ name: "00300.md", text: "| 項目 | 今 |\n| --- | --- |\n" }, row("00400.md", "| 名前 | できた |")])).toEqual([]);
  });

  it("文書を 1 つ足す Pull Request は、索引の行の断片を足せば、まとめの文書を変えずに通る", () => {
    const before = fragmentsOf("README");
    const added = [...documents, "new-feature.md"];
    expect(unlisted(indexRows(before), added)).toEqual(["new-feature.md"]);
    const at = before.findIndex(({ name }) => name === "00400-onboarding.md");
    const after = before.toSpliced(at, 0, { name: "00400-new-feature.md", text: "| 新しい機能 | [新しい機能](new-feature.md) |\n" });
    expect(unlisted(indexRows(after), added)).toEqual([]);
    expect(indexFindings(after)).toEqual([]);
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
      ...[...tops, ...details.map((name) => `detail/${name}`)].map((name) => join(DOCS, name)),
      ...ASSEMBLED.filter((name) => name.includes("/")).map((name) => join(DOCS, `${name}.md`)),
      ...readdirSync(join(DOCS, "mock"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => join(DOCS, "mock", name, "README.md")),
      ...readdirSync(OPERATIONS).filter((name) => name.endsWith(".md")).map((name) => join(OPERATIONS, name)),
    ];
    /** 断片か用語集のもとのデータから作る文書か。手元に無くても、公開した文書にはある */
    const built = (path: string): boolean => path === join(DOCS, GLOSSARY) || fragmentsOf(relative(DOCS, path).replace(/\.md$/, "")).length > 0;
    const broken = docs.flatMap((from) =>
      [...proseOf(from).matchAll(/\]\(([^)\s]+)\)/g)].flatMap(([, link = ""]) => {
        if (/^[a-z]+:/i.test(link)) return [];
        const [path = "", anchor] = decodeURIComponent(link).split("#");
        const to = path === "" ? from : resolve(dirname(from), path);
        const ok = (existsSync(to) || built(to)) && (anchor === undefined || anchorsOf(to).has(anchor));
        return ok ? [] : [`${relative(ROOT, from)}: ${link}`];
      }),
    );
    expect(broken).toEqual([]);
  });
});

describe("NDF への設定 .ndf/", () => {
  it("どの JSON も、同じ階層に同じ鍵を 2 度書かない（後の値だけが残り、前の値が黙って消える）", () => {
    const files = trackedFiles().filter((path) => matchesGlob(path, ".ndf/*.json"));
    expect(files).toContain(".ndf/project.json");
    // JSON.parse は鍵の重なりを通す。yaml は JSON も読み、鍵が重なると例外にする
    for (const path of files) expect(() => parse(readFileSync(join(ROOT, path), "utf8")), path).not.toThrow();
    expect(() => parse('{ "workflow": { "a": 1 }, "workflow": { "b": 2 } }')).toThrow("unique");
  });

  it("マージで作り直すコマンドの組が、リポジトリの設計書の表と同じ順で同じである", () => {
    const { workflow } = JSON.parse(readFileSync(join(ROOT, ".ndf", "project.json"), "utf8")) as {
      workflow: { regenerate: { command: string }[] };
    };
    const [, section = ""] = readFileSync(join(DETAIL, "repository.md"), "utf8").split("\n## マージで作り直すファイル\n");
    const [body = ""] = section.split("\n## ");
    const documented = [...body.matchAll(/^\|.*\| `([^`]+)` \|$/gm)].map(([, command]) => command);
    expect(documented).toEqual(workflow.regenerate.map(({ command }) => command));
  });
});
