import type { Nodes, PhrasingContent, Root, Text } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown, gfmToMarkdown } from "mdast-util-gfm";
import { toMarkdown } from "mdast-util-to-markdown";
import { gfm } from "micromark-extension-gfm";

// 承認資料の Markdown を、フロントが安全に描ける形にする（docs/nd-factory/detail/decisions.md の「承認資料」）。
// URL は人が資料を開くのに要るので、どのサイトのものも替えない。シークレットの形の値を伏せるのは redact だけで、ここでは伏せない

/** 押せるリンクにする URL か。http と https だけで、`javascript:` などは文字のまま残す */
export const isWebUrl = (url: string): boolean => /^https?:\/\/[^\s\\]+$/i.test(url);

const parse = (markdown: string): Root => fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
const write = (tree: Root): string => toMarkdown(tree, { extensions: [gfmToMarkdown()] }).trimEnd();

const textNode = (value: string): Text => ({ type: "text", value });
const textOf = (node: Nodes): string => ("value" in node ? node.value : "children" in node ? (node.children as Nodes[]).map(textOf).join("") : "");

// 段落を子に持てる節。生の HTML をこの下で文字に変えるときは段落に包む
const BLOCK_PARENTS: ReadonlySet<Nodes["type"]> = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);

// 生の HTML は文字に変える。描くものによって URL と読む属性が違う
function cleanHtml(value: string, parent: Nodes): Nodes[] {
  const text = textNode(value);
  return BLOCK_PARENTS.has(parent.type) ? [{ type: "paragraph", children: [text] }] : [text];
}

// http と https だけをリンクにする。ほかは、行き先を文字で残す
function cleanLink(node: Extract<Nodes, { type: "link" }>): Nodes[] {
  if (isWebUrl(node.url)) return [{ ...node, title: null }];
  return textOf(node) === node.url ? [textNode(node.url)] : [...(node.children as PhrasingContent[]), textNode(`（${node.url}）`)];
}

// 画像はリンクにする。資料を開いただけで、ほかのサイトへ読み込みに行かせない
const cleanImage = (node: Extract<Nodes, { type: "image" }>): Nodes[] => cleanLink({ type: "link", url: node.url, children: [textNode(node.alt || node.url)] });

function cleanNode(node: Nodes, parent: Nodes): Nodes[] {
  if ("children" in node) (node as { children: Nodes[] }).children = (node.children as Nodes[]).flatMap((child) => cleanNode(child, node));
  switch (node.type) {
    case "html":
      return cleanHtml(node.value, parent);
    case "link":
      return cleanLink(node);
    case "image":
      return cleanImage(node);
    case "imageReference":
      return [{ type: "linkReference", identifier: node.identifier, label: node.label ?? null, referenceType: "full", children: [textNode(node.alt || node.identifier)] }];
    case "definition":
      return isWebUrl(node.url) ? [{ ...node, title: null }] : [];
    default:
      return [node];
  }
}

const cleanOnce = (markdown: string): string => {
  const tree = parse(markdown);
  return write({ ...tree, children: tree.children.flatMap((child) => cleanNode(child, tree)) as Root["children"] });
};

const PASSES = 4;

/** 生の HTML と、http・https でないリンクと、画像の読み込みを外す。フロントと同じ解釈で取り出し、書き戻した文をもう一度読んでも変わらないことまで確かめる */
export function cleanMarkdown(markdown: string): string {
  let text = markdown;
  for (let pass = 0; pass < PASSES; pass += 1) {
    const next = cleanOnce(text);
    if (next === text) return text;
    text = next;
  }
  // 書き戻すたびに読みが変わる文。Markdown として読まれないよう、コードにする
  return write({ type: "root", children: [{ type: "code", value: markdown }] });
}
