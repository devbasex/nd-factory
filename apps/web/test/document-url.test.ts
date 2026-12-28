import { describe, expect, it } from "vitest";
import { documentUrlOf } from "../src/screens/documents/document-url.ts";

// R22 の URL と文書のタブの対応（docs/nd-factory/detail/panel-layout.md の「文書のパネル」）
const DOCS = "/p/prj_1/docs";

describe("R22 の URL が指す文書", () => {
  it("版・表示・見出しが違っても、同じ文書は同じタブになる", () => {
    const base = documentUrlOf(`${DOCS}?repo=acme%2Fweb&path=docs%2Fa.md`)!;
    expect(base.id).not.toBeNull();
    expect(documentUrlOf(`${DOCS}?repo=acme/web&ref=pr:7&path=docs/a.md&view=source#目的`)?.id).toBe(base.id);
    expect(documentUrlOf(`${DOCS}?doc=doc_1&ref=commit:abc`)?.id).toBe(documentUrlOf(`${DOCS}?doc=doc_1`)?.id);
  });

  it("文書・リポジトリ・プロジェクトのどれかが違えば、別のタブになる", () => {
    const ids = [`${DOCS}?repo=acme/web&path=a.md`, `${DOCS}?repo=acme/web&path=b.md`, `${DOCS}?repo=acme/api&path=a.md`, "/p/prj_2/docs?repo=acme/web&path=a.md", `${DOCS}?doc=a.md`].map((to) => documentUrlOf(to)?.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each([DOCS, `${DOCS}?repo=acme/web&ref=pr:7`, `${DOCS}?path=docs/a.md`, `${DOCS}?repo=shared_documents`])("文書を決めていない URL は、一覧を指す: %s", (to) => {
    expect(documentUrlOf(to)).toMatchObject({ projectId: "prj_1", id: null });
  });

  it("文書を指さない URL は一覧を開き、リポジトリを省いた path と Pull Request の版だけの URL は、読んでから文書を決める", () => {
    const of = (query: string) => {
      const { names, settles } = documentUrlOf(`${DOCS}${query}`)!;
      return { names, settles };
    };
    for (const query of ["", "?repo=acme/web", "?repo=acme/web&ref=branch:next", "?repo=shared_documents"]) expect(of(query), query).toEqual({ names: false, settles: false });
    expect(of("?repo=acme/web&ref=pr:7")).toEqual({ names: false, settles: true });
    expect(of("?path=docs/a.md")).toEqual({ names: true, settles: true });
    for (const query of ["?repo=acme/web&path=a.md", "?repo=acme/web&ref=pr:7&path=a.md", "?doc=doc_1"]) expect(of(query), query).toEqual({ names: true, settles: false });
  });

  it("一覧の URL は、リポジトリと版だけを残す。共有文書の URL は、一覧のリポジトリを決めない", () => {
    expect(documentUrlOf(`${DOCS}?repo=acme/web&ref=pr:7&path=docs/a.md#x`)?.list).toBe(`${DOCS}?repo=acme%2Fweb&ref=pr%3A7`);
    expect(documentUrlOf(`${DOCS}?doc=doc_1&ref=commit:abc`)?.list).toBeNull();
  });

  it.each(["/", "/me", "/p/prj_1/themes/t", "https://evil.example.com/p/prj_1/docs?doc=doc_1", "//evil.example.com/p/prj_1/docs"])("R22 のほかの行き先は読まない: %s", (to) => {
    expect(documentUrlOf(to)).toBeNull();
  });
});
