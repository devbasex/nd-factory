import { decodeEntities } from "@nd-factory/core/document-title";

// 文書の検索の、文字のそろえ方と抜粋（docs/nd-factory/detail/documents.md の「検索」）

const EXCERPT_BEFORE = 40;
const EXCERPT_AFTER = 80;
// 中の文字をフロントに出さない要素
const HIDDEN = ["script", "style"];
// 文の途中に置く要素。前後の文字をつなげて探せるようにする
const INLINE: ReadonlySet<string> = new Set(["a", "abbr", "b", "code", "del", "em", "i", "ins", "kbd", "mark", "q", "s", "samp", "small", "span", "strong", "sub", "sup", "u", "var", "wbr"]);

// HTML の、フロントに出る文字。信頼しない大きな HTML でも時間が長さに比例するよう、正規表現で組を探さず、先頭から 1 度だけ読む
function htmlText(html: string): string {
  // 位置をそろえるため、長さの変わらない英字だけを小文字にする
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const parts: string[] = [];
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) break;
    parts.push(html.slice(at, open));
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    const [, closing = "", name = ""] = /^<(\/?)([a-z][a-z0-9]*)?/.exec(lower.slice(open, open + 32)) ?? [];
    if (name === "" && html[open + 1] !== "!") {
      // タグでない「<」
      parts.push("<");
      at = open + 1;
      continue;
    }
    const close = HIDDEN.includes(name) && closing === "" ? lower.indexOf(`</${name}`, open) : open;
    const end = close < 0 ? -1 : html.indexOf(">", close);
    parts.push(INLINE.has(name) ? "" : " ");
    at = end < 0 ? html.length : end + 1;
  }
  parts.push(html.slice(at));
  return decodeEntities(parts.join(""));
}

// 全角と半角をそろえ、続く空白と改行を 1 つの空白にする
const normalized = (text: string): string => text.normalize("NFKC").replace(/\s+/g, " ").trim();
// 小文字にする。長さの変わる文字は残し、抜粋を切り出す位置をずらさない
const lowered = (text: string): string => text.replace(/\p{Lu}/gu, (letter) => (letter.toLowerCase().length === letter.length ? letter.toLowerCase() : letter));

/** 大文字と小文字・全角と半角の違いをそろえた文字 */
export const foldedOf = (text: string): string => lowered(normalized(text));

/** 検索の対象にする本文の文字。Markdown は書いたままの文字、HTML はフロントに出る文字 */
export const searchableOf = (format: "markdown" | "html", text: string): string => normalized(format === "html" ? htmlText(text) : text);

/** 最初に当たった所と、その前後。当たらなければ null */
export function excerptOf(text: string, folded: string): { before: string; hit: string; after: string } | null {
  const at = lowered(text).indexOf(folded);
  if (at < 0) return null;
  const end = at + folded.length;
  return { before: text.slice(Math.max(0, at - EXCERPT_BEFORE), at), hit: text.slice(at, end), after: text.slice(end, end + EXCERPT_AFTER) };
}
