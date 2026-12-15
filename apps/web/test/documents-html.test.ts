import { describe, expect, it } from "vitest";
import { frameHtml } from "../src/screens/documents/html-frame.tsx";
import type { OpenDocument } from "../src/screens/documents/links.ts";

// 枠に渡す HTML（docs/nd-factory/detail/documents.md の「HTML の描き方」）。届かないことは e2e が本物のブラウザーで確かめる

const ORIGIN = "https://app.example.com";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const OPEN: OpenDocument = { repository: "acme/web", commit: COMMIT, path: "docs/a.html", paths: new Set(["docs/a.html", "docs/b.html"]) };
const framed = (html: string) => new DOMParser().parseFromString(frameHtml(html, OPEN, (path, hash) => `/p/x/docs?path=${path}#${hash}`, ORIGIN), "text/html");

describe("枠に渡す HTML", () => {
  it("先頭に CSP と base を置き、文書の持つ base・CSP・スクリプト・枠を外し、見た目は残す", () => {
    const found = framed('<html><head><base href="https://evil.example"><meta http-equiv="refresh" content="0;url=/"><style>h1{color:red}</style><script>1</script></head><body><h1 style="margin:0">題</h1><iframe src="/"></iframe><object data="/"></object><embed src="/"></body></html>');
    expect([...found.head.children].map((e) => e.tagName)).toEqual(["META", "BASE", "STYLE"]);
    expect(found.querySelector("meta")?.content).toContain("default-src 'none'");
    expect(found.querySelector("base")?.getAttribute("href")).toBe("about:srcdoc");
    expect(found.querySelector("script, iframe, object, embed")).toBeNull();
    expect(found.querySelector("h1")?.getAttribute("style")).toBe("margin:0");
  });

  it.each([
    ["#top", "#top", null],
    ["a.html#sec", "#sec", null],
    ["b.html#sec", `${ORIGIN}/p/x/docs?path=docs/b.html#sec`, "_top"],
    ["../src/x.ts", `https://github.com/acme/web/blob/${COMMIT}/src/x.ts`, "_blank"],
    ["https://example.com/a", "https://example.com/a", "_blank"],
    ["javascript:alert(1)", null, null],
    ["http://localhost:3000/", null, null],
  ])("リンク %s を書き直す", (href, expected, target) => {
    const link = framed(`<a href="${href}" target="_self" ping="https://evil.example">x</a>`).querySelector("a")!;
    expect([link.getAttribute("href"), link.getAttribute("target")]).toEqual([expected, target]);
    expect(link.hasAttribute("ping")).toBe(false);
  });

  it("図（SVG）の中のリンクも書き直す", () => {
    const link = framed('<svg><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>').querySelector("svg a")!;
    expect(link.attributes).toHaveLength(0);
  });
});
