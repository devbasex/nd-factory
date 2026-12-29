import { describe, expect, it } from "vitest";
import { fitted } from "../../src/modules/decisions/material.ts";
import { cleanMarkdown, isWebUrl } from "../../src/modules/decisions/urls.ts";

// 承認資料の Markdown の掃除（docs/nd-factory/detail/decisions.md の「承認資料」）

const WEB = "https://github.com/acme/web";

// 人が資料を開くのに要る URL は、どのサイトのものも替えない。シークレットの形の値を伏せるのは redact だけである
const URLS: readonly (readonly [string, string])[] = [
  ["PR", `${WEB}/pull/12#discussion_r99`],
  ["ブランチで指すファイル", `${WEB}/blob/main/README.md`],
  ["フォルダ", `${WEB}/tree/main/docs`],
  ["リリース", `${WEB}/releases/tag/v1.0.0`],
  ["比較", `${WEB}/compare/v1.0.0...v1.1.0`],
  ["検証環境のページ", "https://staging.example.com/admin/members?tab=all#top"],
  ["共有文書", "https://nd.example.com/documents/doc_1?version=2"],
  ["ポートの付いた手元のページ", "http://localhost:3000/tenants"],
  ["公式の文書", "https://docs.example.com/guide/?token=page2"],
];

describe("URL は替えない", () => {
  it.each(URLS)("%s", (_name, url) => {
    expect(isWebUrl(url)).toBe(true);
    expect(cleanMarkdown(`[見る](${url})`)).toBe(`[見る](${url})`);
    expect(cleanMarkdown(`\`KEY=${url}\``)).toBe(`\`KEY=${url}\``);
    const bare = cleanMarkdown(`見る ${url} と`);
    expect(bare).toContain(url);
    expect(cleanMarkdown(bare)).toBe(bare);
  });
});

describe("Markdown の掃除", () => {
  it("メールと相対のリンクと script のリンクは、リンクにせず、行き先を文字で残す", () => {
    for (const url of ["mailto:ops@example.com", "docs/a.md", "#top", "//example.com/x", "javascript:alert(1)"]) {
      const cleaned = cleanMarkdown(`[a](${url})`);
      expect(cleaned.replaceAll("\\", "")).toBe(`a（${url}）`);
      expect(cleaned).not.toMatch(/\]\(|</);
    }
  });

  it("生の HTML は、文字として残す", () => {
    expect(cleanMarkdown("<script>alert(1)</script>")).toBe("\\<script>alert(1)\\</script>");
  });

  it("見出し・箇条書き・表・コードは、読める形のまま残す", () => {
    const markdown = "## 目的\n\n* 外部の IdP に任せる\n* `npm run lint`\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n```ts\nconst a = 1;\n```";
    expect(cleanMarkdown(markdown)).toBe(markdown);
  });

  it("掃除で長くなっても上限に収める", () => {
    const { text, cut } = fitted("http://a.b ".repeat(100), 200, cleanMarkdown);
    expect(text.length).toBeLessThanOrEqual(200);
    expect(cut).toBe(true);
  });
});

// 現状固定: 節の種類ごとの書き戻しの結果を固定する（リファクタリング #1264 の前の出力）
describe("節の種類ごとの書き戻し", () => {
  const FILE_URL = "https://files.example.com/x";
  const PR_URL = `${WEB}/pull/1`;

  it.each([
    ["ブロックの生の HTML", "<b>x</b>", "\\<b>x\\</b>"],
    ["引用の中の生の HTML", "> <b>x</b>", "> \\<b>x\\</b>"],
    ["箇条書きの中の生の HTML", "* <b>x</b>", "* \\<b>x\\</b>"],
    ["脚注の中の生の HTML", "a[^1]\n\n[^1]: <b>x</b>", "a[^1]\n\n[^1]: \\<b>x\\</b>"],
    ["文の中の生の HTML", "文 <b>x</b> 文", "文 \\<b>x\\</b> 文"],
    ["コードの言語と付記", `\`\`\`sh ${FILE_URL}\nx\n\`\`\``, `\`\`\`sh ${FILE_URL}\nx\n\`\`\``],
    ["言語の無いコード", `\`\`\`\nx\n\`\`\``, `\`\`\`\nx\n\`\`\``],
    ["リンクの題", `[見る](${PR_URL} "題")`, `[見る](${PR_URL})`],
    ["表示が URL のリンク", `[${FILE_URL}](${FILE_URL})`, `<${FILE_URL}>`],
    ["山括弧のリンク", `<${FILE_URL}>`, `<${FILE_URL}>`],
    ["表示を持つリンク", `[*強い*](${FILE_URL})`, `[*強い*](${FILE_URL})`],
    ["画像はリンクになる", `![図](${FILE_URL} "題")`, `[図](${FILE_URL})`],
    ["代わりの文の無い画像", `![](${FILE_URL})`, `<${FILE_URL}>`],
    ["参照の画像はリンクになる", `![図][r]\n\n[r]: ${PR_URL}`, `[図][r]\n\n[r]: ${PR_URL}`],
    ["参照の定義の題", `[a][r]\n\n[r]: ${PR_URL} "題"`, `[a][r]\n\n[r]: ${PR_URL}`],
    ["script の参照の定義", "[a][r]\n\n[r]: javascript:alert(1)", "\\[a]\\[r]"],
  ])("%s の書き戻しの結果", (_name, markdown, cleaned) => {
    expect(cleanMarkdown(markdown)).toBe(cleaned);
  });
});
