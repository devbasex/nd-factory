import type { RootContent } from "hast";
import { ID_PREFIX } from "../documents/links.ts";
import { markdownTree, textOf } from "../documents/markdown.ts";
import { fold, wordsOf } from "../frame/search-candidates.ts";
import type { HelpEntry } from "./catalog.ts";

// ヘルプの検索（docs/nd-factory/help.md の「検索」）。文字列が含まれるかだけを見る

type Searched = { text: string; folded: string };
/** 文書を見出しで区切った 1 つ。最初の見出しの前は、見出しが空で slug が無い */
export type HelpPart = { slug: string | undefined; heading: Searched; body: Searched };
export type HelpHit = { entry: HelpEntry; part: HelpPart | undefined };

function searched(text: string): Searched {
  const line = text.replace(/\s+/g, " ").trim();
  return { text: line, folded: fold(line) };
}

/** 本文を見出しで区切る。見出しの行き先を文書の表示とそろえるため、同じ構文木から作る */
export function helpParts(markdown: string): readonly HelpPart[] {
  const tree = markdownTree(markdown, "", true);
  if (tree === null) return [{ slug: undefined, heading: searched(""), body: searched(markdown) }];
  const headings = new Map(tree.headings.map((heading) => [`${ID_PREFIX}${heading.slug}`, heading]));
  const headingOf = (node: RootContent) => (node.type === "element" ? headings.get(String(node.properties["id"])) : undefined);
  const parts: { slug: string | undefined; heading: string; body: string }[] = [{ slug: undefined, heading: "", body: "" }];
  for (const node of tree.root.children) {
    const heading = headingOf(node);
    if (heading === undefined) parts.at(-1)!.body += textOf(node);
    else parts.push({ slug: heading.slug, heading: heading.text, body: "" });
  }
  return parts.map(({ slug, heading, body }) => ({ slug, heading: searched(heading), body: searched(body) }));
}

/** すべての語を含む文書。題に当たったもの、使う人の文書、見出しに当たったものの順に先に出す。part は、語がいちばん多く当たった所 */
export function findHelp(entries: readonly HelpEntry[], partsOf: (id: string) => readonly HelpPart[], query: string): readonly HelpHit[] {
  const words = wordsOf(query);
  if (words.length === 0) return [];
  const count = (...texts: readonly string[]) => words.filter((word) => texts.some((text) => text.includes(word))).length;
  return entries
    .flatMap((entry) => {
      const parts = partsOf(entry.id);
      const title = fold(entry.title);
      if (count(title, fold(entry.summary), ...parts.flatMap(({ heading, body }) => [heading.folded, body.folded])) < words.length) return [];
      const [best] = parts
        .map((part) => ({ part, all: count(part.heading.folded, part.body.folded), inHeading: count(part.heading.folded) }))
        .filter(({ all }) => all > 0)
        .sort((a, b) => b.all - a.all || b.inHeading - a.inHeading);
      return [{ entry, part: best?.part, inTitle: count(title), forUser: entry.audience === "user" ? 1 : 0, inHeading: best?.inHeading ?? 0 }];
    })
    .sort((a, b) => b.inTitle - a.inTitle || b.forUser - a.forUser || b.inHeading - a.inHeading)
    .map(({ entry, part }) => ({ entry, part }));
}

// 1 文字と、それに付く濁点など。そろえると 1 文字になる組を分けない
const LETTER = /[^][\p{M}\uFF9E\uFF9F]*/gu;

/** 語が当たった範囲を、元の文の位置で返す。そろえると長さの変わる文字（「…」や半角のカナ）があってもずれない */
function rangesOf(text: string, words: readonly string[]): { start: number; end: number }[] {
  const letters: { start: number; end: number }[] = [];
  let folded = "";
  for (const { 0: letter, index: start } of text.matchAll(LETTER)) {
    const same = fold(letter);
    folded += same;
    for (let at = 0; at < same.length; at++) letters.push({ start, end: start + letter.length });
  }
  const found: { start: number; end: number }[] = [];
  for (const word of words) {
    for (let at = folded.indexOf(word); at >= 0; at = folded.indexOf(word, at + word.length)) found.push({ start: letters[at]!.start, end: letters[at + word.length - 1]!.end });
  }
  return found.sort((a, b) => a.start - b.start);
}

export type MarkedPiece = { text: string; hit: boolean };

/** 文を、語に当たった所とほかに分ける */
export function markWords(text: string, words: readonly string[]): readonly MarkedPiece[] {
  const pieces: MarkedPiece[] = [];
  let at = 0;
  for (const { start, end } of rangesOf(text, words)) {
    if (end <= at) continue;
    const from = Math.max(start, at);
    pieces.push({ text: text.slice(at, from), hit: false }, { text: text.slice(from, end), hit: true });
    at = end;
  }
  return [...pieces, { text: text.slice(at), hit: false }].filter((piece) => piece.text !== "");
}

const BEFORE = 20;
const EXCERPT = 90;

/** 最初に当たった語の前後の文 */
export function excerptOf(text: string, words: readonly string[]): string {
  const from = Math.max(0, (rangesOf(text, words)[0]?.start ?? 0) - BEFORE);
  const to = from + EXCERPT;
  return `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
}
