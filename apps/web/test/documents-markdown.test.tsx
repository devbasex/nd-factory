import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { DiagramRenderer, DiagramResult } from "../src/screens/documents/diagram-frame.ts";
import { type OpenDocument, resolveDocumentLink } from "../src/screens/documents/links.ts";
import { markdownTree } from "../src/screens/documents/markdown.ts";
import { MarkdownView } from "../src/screens/documents/markdown-view.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// 文書ビューアの Markdown の描き方（docs/nd-factory/detail/documents.md の「Markdown の描き方」）。Markdown は信頼しない入力

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const OPEN: OpenDocument = { repository: "acme/web", commit: COMMIT, path: "docs/guide/start.md", paths: new Set(["docs/guide/start.md", "docs/design.md"]) };
const ORIGIN = "https://app.example.com";

afterEach(unmountAll);

const drawnBy = (result: DiagramResult): DiagramRenderer => ({ render: async () => result, dispose: () => {} });

async function show(markdown: string, renderer = drawnBy({ kind: "failed", reason: "syntax" })) {
  const tree = markdownTree(markdown, "脚注");
  if (tree === null) throw new Error("解けない");
  const { host } = render(<MarkdownView tree={tree} open={OPEN} documentTo={(path, hash) => `/doc/${path}#${hash}`} origin={ORIGIN} renderer={renderer} />);
  await act(async () => {});
  return { host, tree };
}

describe("文書の中のリンクの行き先", () => {
  const at = (href: string) => resolveDocumentLink(href, OPEN, ORIGIN);

  it("見出しはその場、一覧にある文書は同じ版、ほかのファイルは GitHub の同じコミットへ送る", () => {
    expect(at("#%E8%A6%8B%E5%87%BA%E3%81%97")).toEqual({ kind: "anchor", hash: "見出し" });
    expect(at("../design.md#api")).toEqual({ kind: "document", path: "docs/design.md", hash: "api" });
    expect(at("/docs/design.md")).toEqual({ kind: "document", path: "docs/design.md", hash: "" });
    expect(at("../../src/a b.ts")).toEqual({ kind: "external", href: `https://github.com/acme/web/blob/${COMMIT}/src/a%20b.ts` });
  });

  it("外の https は確認を挟む", () => {
    expect(at("https://example.com/x")).toEqual({ kind: "confirm", href: "https://example.com/x" });
  });

  it.each(["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,x", "vbscript:x", "http://example.com/", "../../../outside.md"])("%s は文字だけにする", (href) => {
    expect(at(href)).toBeNull();
  });

  it.each(["//example.com/x", "\\\\example.com/x"])("ホストだけを書いた %s を、リポジトリのファイルとみなさない", (href) => {
    expect(at(href)?.kind).not.toBe("external");
    expect(at(href)?.kind).not.toBe("document");
  });
});

describe("文書の Markdown", () => {
  it("生の HTML のスクリプト・イベントの属性・style・iframe・フォームを、要素にも属性にもしない", async () => {
    const { host } = await show(
      [
        "<script>window.__xss = 1</script>",
        '<img src="x" onerror="window.__xss = 2">',
        '<svg onload="window.__xss = 3"><a href="javascript:1">x</a></svg>',
        '<iframe src="https://example.com"></iframe>',
        '<form action="https://example.com"><input name="password"></form>',
        '<p style="position:fixed" onclick="window.__xss = 4">文</p>',
        '<a href="javascript:window.__xss=5">押す</a>',
      ].join("\n\n"),
    );
    expect(host.querySelector("script, iframe, svg, img, form, style, input:not([type=checkbox])")).toBeNull();
    const attributes = [...host.querySelectorAll("*")].flatMap((element) => element.getAttributeNames());
    expect(attributes.filter((name) => name.startsWith("on") || name === "style")).toEqual([]);
    // 残る行き先は、画像を GitHub で開くリンクだけ
    expect([...host.querySelectorAll<HTMLAnchorElement>("a[href]")].map((a) => new URL(a.href).origin)).toEqual(["https://github.com"]);
    expect(host.textContent).toContain("押す");
  });

  it("折りたたみ・表・脚注を描き、脚注の行き来の先が文書の中にある", async () => {
    const { host } = await show("<details><summary>開く</summary>\n\n中身\n\n</details>\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n文[^1]\n\n[^1]: 注\n");
    expect(host.querySelector("details > summary")?.textContent).toBe("開く");
    expect(host.querySelector(".nd-scroll > table td")?.textContent).toBe("1");
    const links = [...host.querySelectorAll("a")];
    expect(links).toHaveLength(2);
    for (const link of links) {
      const id = `user-content-${new URL(link.href, ORIGIN).hash.slice(1)}`;
      expect(host.querySelector(`[id="${id}"]`), id).not.toBeNull();
    }
    const label = host.querySelector("[aria-describedby]")?.getAttribute("aria-describedby");
    expect(host.querySelector(`[id="${label}"]`)?.textContent).toBe("脚注");
  });

  it("見出しに GitHub と同じアンカーを付け、重なれば番号を足し、文書が書いた id を使わない", async () => {
    const { host, tree } = await show('---\ntitle: 外す\n---\n# API の操作\n\n## 例\n\n## 例\n\n<h2 id="main">本文</h2>\n');
    expect(tree.headings).toEqual([
      { depth: 1, slug: "api-の操作", text: "API の操作" },
      { depth: 2, slug: "例", text: "例" },
      { depth: 2, slug: "例-1", text: "例" },
      { depth: 2, slug: "本文", text: "本文" },
    ]);
    // ページの題が h1 なので 1 つ下げる
    expect([...host.querySelectorAll("h1, h2, h3")].map((h) => `${h.tagName}#${h.id}`)).toEqual([
      "H2#user-content-api-の操作",
      "H3#user-content-例",
      "H3#user-content-例-1",
      "H3#user-content-本文",
    ]);
    expect(host.textContent).not.toContain("外す");
  });

  it("コードは言語の名前とコピーのボタンを持ち、知っている言語だけを色分けする", async () => {
    const { host } = await show("```ts\nconst a = 1;\n```\n\n```acme\nconst\n```\n");
    const blocks = [...host.querySelectorAll(".nd-code-block")];
    expect(blocks.map((b) => b.querySelector(".nd-code-head span")?.textContent)).toEqual(["ts", "acme"]);
    expect(blocks[0]?.querySelector(".hljs-keyword")?.textContent).toBe("const");
    expect(blocks[1]?.querySelector("[class^=hljs]")).toBeNull();
    expect(blocks[0]?.querySelector("button")).not.toBeNull();
  });

  it("画像は、代わりの文と、GitHub で開くリンクにする", async () => {
    const { host } = await show("![構成](../img/a.png)");
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("構成");
    expect(host.querySelector("a")?.href).toBe(`https://github.com/acme/web/blob/${COMMIT}/docs/img/a.png`);
  });

  it("外のリンクは、確認のダイアログに行き先を出す", async () => {
    const { host } = await show("[外](https://example.com/x)");
    expect(host.querySelector("a")).toBeNull();
    click(buttonNamed(host, "外"));
    expect(document.querySelector("dialog")?.textContent).toContain("https://example.com/x");
  });
});

describe("mermaid の図", () => {
  const MARKDOWN = "```mermaid\nflowchart LR\n  A --> B\n```\n";

  it("描けた SVG は <img> で出し、ソースを添える", async () => {
    const { host } = await show(MARKDOWN, drawnBy({ kind: "drawn", svg: '<svg xmlns="http://www.w3.org/2000/svg"/>', width: 120, height: 40 }));
    const image = host.querySelector("img");
    expect(image?.src.startsWith("data:image/svg+xml")).toBe(true);
    expect(image?.width).toBe(120);
    expect(host.querySelector("details code")?.textContent).toBe("flowchart LR\n  A --> B");
  });

  it.each([
    ["syntax", "表示できませんでした"],
    ["timeout", "時間内に"],
    ["unavailable", "部品を読み込めなかった"],
  ] as const)("描けない図（%s）は、理由とソースを出す", async (reason, text) => {
    const { host } = await show(MARKDOWN, drawnBy({ kind: "failed", reason, detail: "Parse error" }));
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector('[role="note"]')?.textContent).toContain(text);
    expect(host.querySelector('[role="note"]')?.textContent).toContain("Parse error");
    expect(host.querySelector("pre")?.textContent).toBe("flowchart LR\n  A --> B");
  });
});
