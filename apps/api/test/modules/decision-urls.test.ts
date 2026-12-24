import { describe, expect, it } from "vitest";
import { fitted } from "../../src/modules/decisions/material.ts";
import { cleanMarkdown, cleanText, HIDDEN_URL, isAllowedUrl } from "../../src/modules/decisions/urls.ts";

// 承認資料に載せる URL の条件（docs/nd-factory/detail/decisions.md の「承認資料」）

const SHA = "0123456789abcdef0123456789abcdef01234567";
const WEB = "https://github.com/acme/web";

describe("載せてよい URL", () => {
  it.each([
    `${WEB}/pull/12`,
    `${WEB}/pull/12/files`,
    `${WEB}/pull/12#issuecomment-99`,
    `${WEB}/pull/12#discussion_r99`,
    `${WEB}/pull/12#pullrequestreview-99`,
    `${WEB}/issues/3`,
    `${WEB}/commit/${SHA}`,
    `${WEB}/blob/${SHA}/docs/design.md#L3-L9`,
    `${WEB}/actions/runs/1234/job/5`,
  ])("%s を残す", (url) => {
    expect(isAllowedUrl(url)).toBe(true);
    expect(cleanText(`見る: ${url}.`)).toBe(`見る: ${url}.`);
    expect(cleanMarkdown(`[見る](${url})`)).toBe(`[見る](${url})`);
  });

  it.each([
    ["ほかのホスト", "https://example.com/acme/web/pull/12"],
    ["似たホスト", "https://github.com.example.com/acme/web/pull/12"],
    ["http", "http://github.com/acme/web/pull/12"],
    ["ポート", "https://github.com:443/acme/web/pull/12"],
    ["利用者の名前", "https://acme@github.com/acme/web/pull/12"],
    ["クエリ", `${WEB}/pull/12?token=x`],
    ["任意のフラグメント", `${WEB}/pull/12#secret`],
    ["ブランチで指すファイル", `${WEB}/blob/main/README.md`],
    ["生のファイル", `${WEB}/raw/${SHA}/README.md`],
    ["畳む区切り", `${WEB}/blob/${SHA}/../../../x`],
    ["符号化した畳む区切り", `${WEB}/blob/${SHA}/%2e%2E/x`],
    ["リポジトリの外のページ", "https://github.com/settings/tokens"],
    ["ほかのスキーム", "ftp://example.com/x"],
  ])("%s は「載せない URL」に替わる", (_name, url) => {
    expect(isAllowedUrl(url)).toBe(false);
    expect(cleanText(`見る: ${url}`)).toBe(`見る: ${HIDDEN_URL}`);
    expect(cleanMarkdown(`見る: ${url}`)).not.toContain(url);
    expect(cleanMarkdown(`[ここ](${url})`)).toBe(`ここ（${HIDDEN_URL}）`);
  });
});

describe("Markdown の中の URL", () => {
  const BAD = "https://files.example.com/x?sig=1";

  it.each([
    ["表示の文字", `[${BAD}](${WEB}/pull/1)`],
    ["リンクの題", `[a](${WEB}/pull/1 "${BAD}")`],
    ["参照のリンク", `[a][r]\n\n[r]: ${BAD}`],
    ["画像", `![図](${BAD})`],
    ["画像の代わりの文", `![${BAD}](${WEB}/pull/1)`],
    ["コードの中", `\`${BAD}\`\n\n\`\`\`sh ${BAD}\ncurl ${BAD}\n\`\`\``],
    ["表の中", `| a |\n| --- |\n| ${BAD} |`],
    ["山括弧", `<${BAD}>`],
    ["生の HTML", `<a href="${BAD}">x</a>\n\n文 <img src="${BAD}"> 文`],
    ["脚注", `a[^1]\n\n[^1]: ${BAD}`],
    ["スキームの無い形", "www.files.example.com/x?sig=1"],
    // 設定値として書いた URL。直前の文字（=）によらず探す（#175）
    ["インラインのコードの設定値", `\`KEY=${BAD}\``],
    ["コードブロックの設定値", `\`\`\`sh\nexport KEY=${BAD}\n\`\`\``],
    ["リンクの題の設定値", `[a](${WEB}/pull/1 "KEY=${BAD}")`],
  ])("%s も探す", (_name, markdown) => {
    const cleaned = cleanMarkdown(markdown);
    expect(cleaned).not.toMatch(/files\.example\.com|sig=1/);
    // もう一度掛けても変わらない
    expect(cleanMarkdown(cleaned)).toBe(cleaned);
  });

  it("コードに設定値として書いた署名つき URL は、「載せない URL」に替わる", () => {
    const signed = "https://files.example.com/x?X-Amz-Signature=abc";
    expect(cleanMarkdown(`\`KEY=${signed}\``)).toBe(`\`KEY=${HIDDEN_URL}\``);
    expect(cleanMarkdown(`\`\`\`sh\nKEY=${signed}\n\`\`\``)).toBe(`\`\`\`sh\nKEY=${HIDDEN_URL}\n\`\`\``);
  });

  it("メールと相対のリンクと script のリンクは、リンクにしない", () => {
    for (const url of ["mailto:ops@example.com", "docs/a.md", "#top", "//example.com/x", "javascript:alert(1)"]) expect(cleanMarkdown(`[a](${url})`)).toBe(`a（${HIDDEN_URL}）`);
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

  it("長い 1 行でも、長さに比例する時間で終わる", () => {
    const started = performance.now();
    cleanText("a".repeat(1_000_000));
    cleanText(`https://${")".repeat(500_000)}x`);
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

// 現状固定: 節の種類ごとの書き戻しの結果を固定する（リファクタリング #1264 の前の出力）
describe("節の種類ごとの書き戻し", () => {
  const FILE_URL = "https://files.example.com/x";
  const PR_URL = `${WEB}/pull/1`;

  it.each([
    ["ブロックの生の HTML", `<b>${FILE_URL}</b>`, `\\<b>${HIDDEN_URL}\\</b>`],
    ["引用の中の生の HTML", `> <b>${FILE_URL}</b>`, `> \\<b>${HIDDEN_URL}\\</b>`],
    ["箇条書きの中の生の HTML", `* <b>${FILE_URL}</b>`, `* \\<b>${HIDDEN_URL}\\</b>`],
    ["脚注の中の生の HTML", `a[^1]\n\n[^1]: <b>${FILE_URL}</b>`, `a[^1]\n\n[^1]: \\<b>${HIDDEN_URL}\\</b>`],
    ["文の中の生の HTML", `文 <b>${FILE_URL}</b> 文`, `文 \\<b>${HIDDEN_URL}\\</b> 文`],
    ["コードの言語と付記", `\`\`\`sh ${FILE_URL}\nx\n\`\`\``, `\`\`\`sh ${HIDDEN_URL}\nx\n\`\`\``],
    ["言語の無いコード", `\`\`\`\nx\n\`\`\``, `\`\`\`\nx\n\`\`\``],
    ["載せてよいリンクの題", `[見る](${PR_URL} "題")`, `[見る](${PR_URL})`],
    ["表示が URL のリンク", `[${FILE_URL}](${FILE_URL})`, HIDDEN_URL],
    ["山括弧のリンク", `<${FILE_URL}>`, HIDDEN_URL],
    ["表示を持つリンク", `[*強い*](${FILE_URL})`, `*強い*（${HIDDEN_URL}）`],
    ["載せてよい画像の題と代わりの文", `![図 ${FILE_URL}](${PR_URL} "題")`, `![図 ${HIDDEN_URL}](${PR_URL})`],
    ["載せない画像", `![図 ${FILE_URL}](${FILE_URL})`, `図 ${HIDDEN_URL}（${HIDDEN_URL}）`],
    ["代わりの文の無い載せない画像", `![](${FILE_URL})`, `（${HIDDEN_URL}）`],
    ["参照の画像", `![図 ${FILE_URL}][r]\n\n[r]: ${PR_URL}`, `![図 ${HIDDEN_URL}][r]\n\n[r]: ${PR_URL}`],
    ["載せてよい参照の定義の題", `[a][r]\n\n[r]: ${PR_URL} "題"`, `[a][r]\n\n[r]: ${PR_URL}`],
    ["載せない参照の定義", `[a][r]\n\n[r]: ${FILE_URL}`, `\\[a]\\[r]`],
  ])("%s の書き戻しの結果", (_name, markdown, cleaned) => {
    expect(cleanMarkdown(markdown)).toBe(cleaned);
  });
});
