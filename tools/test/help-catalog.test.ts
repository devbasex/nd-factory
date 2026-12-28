import { readHelpData } from "@nd-factory/contracts/help-docs";
import { HELP_PATH, helpCatalog, helpPage } from "@nd-factory/contracts/help";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listedPlace, ROOT } from "./support/docs-text.ts";
import { helpFindings, type HelpRepository } from "./support/help-check.ts";
import { helpWorktree } from "./support/help-worktree.ts";

// ヘルプの目次の検査（docs/nd-factory/help.md の「CI の検査」）。固定した ai-plugins の分は、取得が要るので help-catalog.integration.test.ts が見る

const NDF = "acme/ndf";
const document = { title: "題", summary: "説明", section: "使い方", covers: ["src/**"] };
const values = { audience: "user", en: { title: "Title", summary: "Summary" } };

/** 誤りの無い見本。両方のリポジトリに、見出しと画像へのリンクを持つ文書が 1 本ずつある */
const sample = () => ({
  catalog: {
    version: 1,
    include: [
      { paths: ["docs/*.md"], exclude: ["docs/skip.md"] },
      { repository: NDF, paths: ["manual/*.md"], exclude: ["manual/skip.md"] },
    ],
    documents: [
      { ...document, path: "docs/a.md" },
      { ...document, repository: NDF, path: "manual/b.md" },
      { title: "外", summary: "説明", section: "外部の資料", external: true, url: "https://example.com/" },
    ] as Record<string, unknown>[],
  },
  page: {
    version: 1,
    source: { repository: NDF, commit: "a".repeat(40), tag: "ndf--v1.2.3" },
    sections: [
      { section: "使い方", id: "use", en: "Use" },
      { section: "外部の資料", id: "external", en: "External" },
    ],
    documents: [
      { ...values, path: "docs/a.md", id: "a", first: true },
      { ...values, repository: NDF, path: "manual/b.md", id: "b" },
    ] as Record<string, unknown>[],
    external: [{ url: "https://example.com/", en: values.en }],
    excluded: [
      { path: "docs/skip.md", reason: "理由" },
      { repository: NDF, path: "manual/skip.md", reason: "理由" },
    ],
  },
  here: { "docs/a.md": "# 題\n\n## 節\n[節](#節)・[隣](skip.md#隣)・![図](img/a.png)", "docs/skip.md": "# 隣", "docs/img/a.png": "", "src/x.ts": "" } as Record<string, string>,
  pinned: { "manual/b.md": "[隣](skip.md#隣)・[置き場](../src/)・![図](img/b.png)", "manual/skip.md": "# 隣", "manual/img/b.png": "", "src/x.py": "" } as Record<string, string>,
});
type Sample = ReturnType<typeof sample>;

const repository = (files: Record<string, string>): HelpRepository => ({ ...listedPlace(Object.keys(files), (path) => files[path] ?? ""), files: Object.keys(files) });

function findings(edit: (data: Sample) => void): string[] {
  const data = sample();
  edit(data);
  return helpFindings({ catalog: helpCatalog.parse(data.catalog), page: helpPage.parse(data.page) }, repository(data.here), repository(data.pinned));
}

describe("ヘルプの目次の誤りを見つける", () => {
  it("誤りの無い目次では、何も見つけない", () => {
    expect(findings(() => undefined)).toEqual([]);
  });

  it.each<[string, (data: Sample) => void, string]>([
    ["目次にある文書が nd-factory に無い", ({ here }) => delete here["docs/a.md"], "docs/a.md: 目次にあるのに無い"],
    ["目次にある文書が ai-plugins に無い", ({ pinned }) => delete pinned["manual/b.md"], "manual/b.md: 目次にあるのに無い"],
    ["載せる範囲の nd-factory の文書がどこにも無い", ({ here }) => (here["docs/new.md"] = ""), "docs/new.md: 載せる範囲にある"],
    ["載せる範囲の ai-plugins の文書がどこにも無い", ({ pinned }) => (pinned["manual/new.md"] = ""), "manual/new.md: 載せる範囲にある"],
    ["nd-factory の文書の、ファイルへのリンクが切れている", ({ here }) => (here["docs/a.md"] = "[x](none.md)"), "docs/a.md: none.md が切れている"],
    ["nd-factory の文書の、見出しへのリンクが切れている", ({ here }) => (here["docs/a.md"] = "[x](skip.md#none)"), "docs/a.md: skip.md#none が切れている"],
    ["nd-factory の文書の、画像が切れている", ({ here }) => delete here["docs/img/a.png"], "docs/a.md: img/a.png が切れている"],
    ["ai-plugins の文書の、ファイルへのリンクが切れている", ({ pinned }) => (pinned["manual/b.md"] = "[x](none.md)"), "manual/b.md: none.md が切れている"],
    ["ai-plugins の文書の、見出しへのリンクが切れている", ({ pinned }) => (pinned["manual/b.md"] = "[x](skip.md#none)"), "manual/b.md: skip.md#none が切れている"],
    ["ai-plugins の文書の、画像が切れている", ({ pinned }) => delete pinned["manual/img/b.png"], "manual/b.md: img/b.png が切れている"],
    ["リンクがリポジトリの外を指す", ({ here }) => (here["docs/a.md"] = "[x](../../x.md)"), "docs/a.md: ../../x.md が切れている"],
    ["文書の id が重なる", ({ page }) => (page.documents[1]!["id"] = "a"), "id a: 重なっている"],
    ["分類の id が重なる", ({ page }) => (page.sections[1]!.id = "use"), "id use: 重なっている"],
    ["first が無い", ({ page }) => delete page.documents[0]!["first"], "first: 0 つある"],
    ["first が 2 つある", ({ page }) => (page.documents[1]!["first"] = true), "first: 2 つある"],
    ["文書の値が無い", ({ page }) => page.documents.pop(), `文書 ${NDF}:manual/b.md: help-page.json に値が無い`],
    ["目次に無い文書の値が残っている", ({ catalog }) => catalog.documents.splice(1, 1), `文書 ${NDF}:manual/b.md: help.json に行が無い`],
    ["同じ文書が目次に 2 度ある", ({ catalog }) => catalog.documents.push(catalog.documents[0]!), "文書 :docs/a.md: 2 度ある"],
    ["外部の資料の値が無い", ({ page }) => page.external.pop(), "外部の資料 https://example.com/: help-page.json に値が無い"],
    ["分類の値が無い", ({ page }) => page.sections.pop(), "分類 外部の資料: help-page.json に値が無い"],
    ["載せない理由が無い", ({ page }) => page.excluded.pop(), `載せない文書 ${NDF}:manual/skip.md: help-page.json に値が無い`],
    ["covers が何にも当たらない", ({ catalog }) => (catalog.documents[0]!["covers"] = ["none/**"]), "docs/a.md: covers の none/** に当たるファイルが無い"],
    ["版の無いリポジトリの文書がある", ({ catalog }) => (catalog.documents[1]!["repository"] = "acme/other"), "acme/other: 取り込む版が help-page.json に無い"],
  ])("%s", (_label, edit, expected) => {
    expect(findings(edit)).toContainEqual(expect.stringContaining(expected));
  });

  it.each<[string, (data: Sample) => void]>([
    ["covers が空", ({ catalog }) => (catalog.documents[0]!["covers"] = [])],
    ["covers が無い", ({ catalog }) => delete catalog.documents[0]!["covers"]],
    ["help-page.json に日本語の題がある", ({ page }) => (page.documents[0]!["title"] = "題")],
    ["英語の題の欄に日本語がある", ({ page }) => (page.documents[0]!["en"] = { title: "題", summary: "Summary" })],
    ["載せない理由が空", ({ page }) => (page.excluded[0]!.reason = "")],
  ])("形が受けない: %s", (_label, edit) => {
    expect(() => findings(edit)).toThrow();
  });
});

it("今の目次の、nd-factory の分に誤りが無い", () => {
  expect(helpFindings(readHelpData(ROOT), helpWorktree(), null)).toEqual([]);
});

it("NDF の文書の巡回が、フロントに出す目次を読む", () => {
  const { workflow } = JSON.parse(readFileSync(join(ROOT, ".ndf/project.json"), "utf8")) as { workflow: { doc_patrol: { catalog: string } } };
  expect(workflow.doc_patrol.catalog).toBe(HELP_PATH);
});
