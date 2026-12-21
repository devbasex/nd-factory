import { afterEach, describe, expect, it } from "vitest";
import { DocumentContent, type DocumentEvidence, isMarkdownEvidence, splitMarkdownExcerpt } from "../src/screens/shared/document-content.tsx";
import { render, unmountAll } from "./support/render.tsx";

// 承認の詳細の読む資料の抜粋。Markdown の資料は文書と同じ部品で描き、ブロックの切れ目で切る。ほかは等幅のまま出す（#1661）

afterEach(unmountAll);

const evidenceOf = (kind: DocumentEvidence["kind"], ref: string, excerpt: string): DocumentEvidence => ({ kind, ref, title: "資料", command: null, note: null, url: null, excerpt, clipped: false, redacted: false });
const draw = (evidence: DocumentEvidence) => render(<DocumentContent evidence={evidence} />).host;
// 先に出す所（折り畳みの外）の文字
const headText = (host: HTMLElement) => [...host.querySelectorAll('[data-content="excerpt"] > .nd-excerpt')].map((e) => e.textContent).join("");

describe("Markdown の資料かどうか", () => {
  it("Issue と PR（節の見出しを指すものを含む）と .md のファイルは Markdown、ほかのファイル・コミット・出力は Markdown でない", () => {
    expect(isMarkdownEvidence("issue", "acme/api#34:受け入れ条件")).toBe(true);
    expect(isMarkdownEvidence("file", "acme/plugins:docs/design.md:10-40")).toBe(true);
    expect(isMarkdownEvidence("file", "docs/design.md#決めたこと")).toBe(true);
    expect(isMarkdownEvidence("file", "src/env.ts:10-12")).toBe(false);
    expect(isMarkdownEvidence("commit", "0a1b2c3d")).toBe(false);
    expect(isMarkdownEvidence("output", "npm test")).toBe(false);
  });
});

describe("Markdown の抜粋の描き方", () => {
  it("表・太字・コード・見出しを整えて出し、記号のままの ** と |---| を出さない", () => {
    const host = draw(evidenceOf("file", "docs/design.md", "### 決めたこと\n\n**太字** と `code`\n\n| 項目 | 値 |\n| --- | --- |\n| 環境 | 2 |"));
    for (const tag of ["h4", "strong", "code", ".nd-scroll table th", "td"]) expect(host.querySelector(tag), tag).not.toBeNull();
    expect(host.querySelector('[data-content="excerpt"] pre')).toBeNull();
    for (const mark of ["**", "|", "---", "###", "`"]) expect(host.textContent).not.toContain(mark);
  });

  it("生の HTML とスクリプトは描かない", () => {
    const host = draw(evidenceOf("issue", "#34", '本文\n\n<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n<b>太い</b>'));
    expect(host.querySelector("script, img, b")).toBeNull();
    expect(host.textContent).not.toContain("alert");
    expect(host.textContent).toContain("本文");
  });

  it("Markdown でない資料は、書いたままの文字を等幅で出す", () => {
    const text = "export const A = **1**;\n| a | b |";
    const host = draw(evidenceOf("file", "src/env.ts:10-12", text));
    expect(host.querySelector('[data-content="excerpt"] .nd-code pre')?.textContent).toBe(text);
    expect(host.querySelector('[data-format="markdown"]')).toBeNull();
  });
});

describe("Markdown の抜粋の切り方", () => {
  const table = ["| 項目 | 値 |", "| --- | --- |", ...Array.from({ length: 8 }, (_, i) => `| 行 ${String(i)} | ${String(i)} |`)].join("\n");

  it("表の途中で切らず、表の前の切れ目で切る。続きは表から始まる", () => {
    const { head, rest } = splitMarkdownExcerpt(`## 見出し\n\n段落\n\n${table}`);
    expect(head).toBe("## 見出し\n\n段落");
    expect(rest).toBe(table);
  });

  it("初めのブロックが 6 行より長い表なら、表を丸ごと先に出す", () => {
    const { head, rest } = splitMarkdownExcerpt(`${table}\n\n後の段落`);
    expect(head).toBe(table);
    expect(rest).toBe("後の段落");
  });

  it("箇条書きは項目の切れ目で切る", () => {
    const items = Array.from({ length: 10 }, (_, i) => `- 項目 ${String(i)}\n  続き ${String(i)}`).join("\n");
    const { head, rest } = splitMarkdownExcerpt(items);
    expect(head).toBe("- 項目 0\n  続き 0\n- 項目 1\n  続き 1\n- 項目 2\n  続き 2");
    expect(rest.startsWith("- 項目 3")).toBe(true);
  });

  it("コードの途中では切らない", () => {
    const code = ["```ts", ...Array.from({ length: 8 }, (_, i) => `line${String(i)}`), "```"].join("\n");
    expect(splitMarkdownExcerpt(`前\n\n${code}\n\n後`)).toEqual({ head: "前", rest: `${code}\n\n後` });
  });

  it("収まる抜粋は切らず、改行だけの段落は行の切れ目で切る", () => {
    expect(splitMarkdownExcerpt("1\n\n2")).toEqual({ head: "1\n\n2", rest: "" });
    const lines = Array.from({ length: 10 }, (_, i) => `行 ${String(i)}`);
    expect(splitMarkdownExcerpt(lines.join("\n"))).toEqual({ head: lines.slice(0, 6).join("\n"), rest: lines.slice(6).join("\n") });
  });

  it("描いたとき、先に出す所に表の一部だけが出ることはなく、続きは折り畳みに入る", () => {
    const host = draw(evidenceOf("issue", "#34", `段落\n\n${table}`));
    expect(headText(host)).toBe("段落");
    expect(host.querySelectorAll("details table tr")).toHaveLength(9);
  });
});
