import GithubSlugger from "github-slugger";
import type { Element, Nodes, Root } from "hast";
import { raw } from "hast-util-raw";
import { defaultSchema, sanitize } from "hast-util-sanitize";
import { toHast } from "mdast-util-to-hast";
import { parseMarkdown } from "../../ui/parse-markdown.ts";
import { ID_PREFIX } from "./id-prefix.ts";

// 信頼しない Markdown を、無害化した構文木にする。HTML の文字列は作らない

export type Heading = { depth: number; slug: string; text: string };
export type MarkdownTree = { root: Root; headings: readonly Heading[] };

const FOOTNOTE_LABEL = `${ID_PREFIX}footnote-label`;
const FRONT_MATTER = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

export const textOf = (node: Nodes): string => (node.type === "text" ? node.value : "children" in node ? node.children.map(textOf).join("") : "");

function elementsOf(node: Nodes, found: Element[] = []): Element[] {
  if (node.type === "element") found.push(node);
  if ("children" in node) for (const child of node.children) elementsOf(child, found);
  return found;
}

/**
 * 解けなければ null（呼び手は文字のまま出す）。titled は、文書の題をページの題（h1）に出しているか。文書の先頭の題を外し、ほかの見出しの段は変えない
 */
export function markdownTree(markdown: string, footnoteLabel: string, titled = false): MarkdownTree | null {
  try {
    const parsed = parseMarkdown(markdown.replace(FRONT_MATTER, ""));
    if (parsed === null) return null;
    // 文書が書いた HTML も木に入れてから、木のまま無害化する（GitHub と同じ既定の許可）。id の頭は無害化が付ける
    const tree = sanitize(raw(toHast(parsed, { allowDangerousHtml: true, clobberPrefix: "", footnoteLabel })), { ...defaultSchema, clobberPrefix: ID_PREFIX });
    const root: Root = tree.type === "root" ? tree : { type: "root", children: [tree as Element] };
    // 見出しのアンカーは無害化の後に付ける。文書が見出しに書いた id は使わない
    const slugger = new GithubSlugger();
    const headings = elementsOf(root).flatMap((element): Heading[] => {
      const depth = Number(/^h([1-6])$/.exec(element.tagName)?.[1] ?? 0);
      if (depth === 0) return [];
      const text = textOf(element).trim();
      const slug = slugger.slug(text);
      // 脚注の見出しの id は、脚注の番号の読み上げの名前が指しているので残す
      if (element.properties["id"] !== FOOTNOTE_LABEL) element.properties["id"] = `${ID_PREFIX}${slug}`;
      // ページの題が h1 なので 1 つ下げる
      element.tagName = `h${titled ? Math.max(depth, 2) : Math.min(depth + 1, 6)}`;
      return [{ depth, slug: element.properties["id"] === FOOTNOTE_LABEL ? "footnote-label" : slug, text }];
    });
    const [first] = headings;
    if (!titled || first?.depth !== 1) return { root, headings };
    const title = `${ID_PREFIX}${first.slug}`;
    return { root: { ...root, children: root.children.filter((node) => node.type !== "element" || node.properties["id"] !== title) }, headings: headings.slice(1) };
  } catch {
    return null;
  }
}
