import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

// 文書の名前にする、本文の最初の見出し。一覧を開くたびに数百件を読むので、本文の全体は構文木にせず、見出しの行だけを解く

const MAX_TITLE = 300;
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };

const plain = (node: Nodes): string => ("value" in node ? (node.type === "html" ? "" : node.value) : "children" in node ? (node.children as Nodes[]).map(plain).join("") : "");

function markdownHeading(text: string): string {
  const body = text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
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
  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1] ?? "";
  return title.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name: string) => ENTITIES[name]!);
}

/** 文書の名前。見出しか <title> が無ければ null */
export function titleOf(format: "markdown" | "html", text: string): string | null {
  const title = (format === "markdown" ? markdownHeading(text) : htmlTitle(text)).replace(/\s+/g, " ").trim();
  return title === "" ? null : title.slice(0, MAX_TITLE);
}
