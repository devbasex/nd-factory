import { describe, expect, it } from "vitest";
import { documentOutline, docPaths } from "../src/document-outline.ts";

describe("文書の目次のファイルの形（#721）", () => {
  const leaf = { path: "detail/api.md" };
  const ok = (documents: unknown) => documentOutline.safeParse({ version: 1, documents }).success;

  it("3 段まで通し、4 段目と、題もパスも無い行を拒む", () => {
    expect(ok([leaf, { title: "詳細", children: [{ title: "API", children: [leaf] }] }])).toBe(true);
    expect(ok([{ title: "1", children: [{ title: "2", children: [{ title: "3", children: [leaf] }] }] }])).toBe(false);
    expect(ok([{ children: [leaf] }])).toBe(false);
    expect(ok([{ path: "../secret.md" }])).toBe(false);
  });

  it("文書の置き場は 1〜10 件", () => {
    expect(docPaths.safeParse(["."]).success).toBe(true);
    expect(docPaths.safeParse([]).success).toBe(false);
    expect(docPaths.safeParse(Array(11).fill("docs")).success).toBe(false);
  });
});
