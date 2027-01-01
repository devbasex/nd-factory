import type { RootContent } from "hast";
import { ID_PREFIX } from "../documents/id-prefix.ts";
import { markdownTree, textOf } from "../documents/markdown.ts";

// 検索で見る本文の用意（docs/nd-factory/help.md の「検索」）。解析は重いので、組み立て（scripts/help-plugin.ts）で 1 回だけ行い、ブラウザーでは行わない

/**
 * 文書を見出しで区切った 1 つの文字。text は 1 行目が見出しで、2 行目が本文。最初の見出しの前は、見出しが空で slug が無い。
 * 見出しを単独の文字列で配ると、本番の成果物に操作の見本の値が無いことの検査（scripts/check-dummy-free.ts）が、同じ文の見出しを見本と取り違える
 */
export type HelpText = { slug?: string; text: string };

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** 本文を見出しで区切る。見出しの行き先を文書の表示とそろえるため、同じ構文木から作る */
export function helpTexts(markdown: string): readonly HelpText[] {
  const tree = markdownTree(markdown, "", true);
  if (tree === null) return [{ text: `\n${oneLine(markdown)}` }];
  const headings = new Map(tree.headings.map((heading) => [`${ID_PREFIX}${heading.slug}`, heading]));
  const headingOf = (node: RootContent) => (node.type === "element" ? headings.get(String(node.properties["id"])) : undefined);
  const parts: { slug?: string; heading: string; body: string }[] = [{ heading: "", body: "" }];
  for (const node of tree.root.children) {
    const heading = headingOf(node);
    if (heading === undefined) parts.at(-1)!.body += textOf(node);
    else parts.push({ slug: heading.slug, heading: heading.text, body: "" });
  }
  return parts.map(({ heading, body, ...slug }) => ({ ...slug, text: `${oneLine(heading)}\n${oneLine(body)}` }));
}
