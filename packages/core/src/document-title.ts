import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

// 文書の名前にする、本文の最初の見出し。一覧を開くたびに数百件を読むので、本文の全体は構文木にせず、見出しの行だけを解く

export type DocumentFormat = "markdown" | "html";
const FORMATS: Readonly<Record<string, DocumentFormat>> = { md: "markdown", markdown: "markdown", html: "html", htm: "html" };

/** ファイルの名前から決める文書の形式。Markdown でも HTML でもなければ null */
export const formatOf = (path: string): DocumentFormat | null => FORMATS[/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? ""] ?? null;

const MAX_TITLE = 300;
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', nbsp: " " };

/** HTML の文字の参照を文字に戻す。よく使う名前と、番号だけを扱う */
export function decodeEntities(text: string): string {
  return text.replace(/&(?:(amp|lt|gt|quot|nbsp)|#(\d{1,7})|#x([0-9a-f]{1,6}));/gi, (whole, name: string | undefined, decimal: string | undefined, hex: string | undefined) => {
    if (name !== undefined) return ENTITIES[name.toLowerCase()]!;
    const code = decimal === undefined ? Number.parseInt(hex!, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Markdown の構文木の文字だけ */
export const plain = (node: Nodes): string => ("value" in node ? (node.type === "html" ? "" : node.value) : "children" in node ? (node.children as Nodes[]).map(plain).join("") : "");

/** 先頭の `---` で囲んだ値と、その後ろの本文。無ければ値は空 */
export function frontMatterOf(text: string): { readonly values: string; readonly body: string } {
  const found = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return found === null ? { values: "", body: text } : { values: found[1]!, body: text.slice(found[0].length) };
}

function markdownHeading(text: string): string {
  const { body } = frontMatterOf(text);
  let fence: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) {
      if (mark !== undefined && mark.startsWith(fence)) fence = null;
    } else if (mark !== undefined) fence = mark;
    else if (/^ {0,3}#{1,6}[ \t]+\S/.test(line)) return plain(fromMarkdown(line, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }));
  }
  return "";
}

function htmlTitle(text: string): string {
  return decodeEntities(/<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1] ?? "");
}

/** 文書の名前。見出しか <title> が無ければ null */
export function titleOf(format: DocumentFormat, text: string): string | null {
  const title = (format === "markdown" ? markdownHeading(text) : htmlTitle(text)).replace(/\s+/g, " ").trim();
  return title === "" ? null : title.slice(0, MAX_TITLE);
}

/** Markdown の中の、見出し（heading）の節の本文。下の見出しは含み、同じか上の見出しの前で終わる。その見出しが無ければ null と、ある見出しの並び */
export function sectionOf(text: string, heading: string): { readonly body: string | null; readonly headings: readonly string[] } {
  const normal = (title: string): string => title.normalize("NFKC").replace(/\s+/g, " ").trim();
  const marks = fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children.flatMap((node) =>
    node.type === "heading" ? [{ depth: node.depth, title: normal(plain(node)), start: node.position!.start.offset!, end: node.position!.end.offset! }] : [],
  );
  const headings = marks.map(({ title }) => title);
  const at = headings.indexOf(normal(heading));
  const found = marks[at];
  if (found === undefined) return { body: null, headings };
  const next = marks.slice(at + 1).find(({ depth }) => depth <= found.depth);
  return { body: text.slice(found.end, next?.start), headings };
}
