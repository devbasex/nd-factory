import type { Nodes, PhrasingContent, Root, Text } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown, gfmToMarkdown } from "mdast-util-gfm";
import { toMarkdown } from "mdast-util-to-markdown";
import { gfm } from "micromark-extension-gfm";

// 承認資料に載せる URL を、知っているだけでは何も読めないものに限る（docs/nd-factory/detail/decisions.md の「承認資料」）。
// 条件を外れた URL は「載せない URL」の文字に替える。書かれたままの文字列に当て、URL の部品で直さない（ポートや .. が消えて確かめられない）

export const HIDDEN_URL = "載せない URL";

const REPO = "https://github\\.com/[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+";
const SEGMENT = "[A-Za-z0-9._~%+@,=-]+";
const TARGET = `(?:pull/\\d+(?:/(?:files|commits|checks))?|issues/\\d+|commit/[0-9a-f]{7,40}|blob/[0-9a-f]{40}(?:/${SEGMENT})+|actions/runs/\\d+(?:/job/\\d+)?)`;
const FRAGMENT = "(?:#(?:L\\d+(?:-L\\d+)?|issuecomment-\\d+|discussion_r\\d+|pullrequestreview-\\d+))?";
const ALLOWED = new RegExp(`^${REPO}/${TARGET}${FRAGMENT}$`);
// フロントやブラウザーが畳む区切り（. と .. と、その符号化）
const DOT_SEGMENT = /\/(?:\.|%2e){1,2}(?:[/#]|$)/i;

export const isAllowedUrl = (url: string): boolean => ALLOWED.test(url) && !DOT_SEGMENT.test(url);

// 文の中の URL。文の終わりの記号は URL に含めない。差分は 1 MB まであるので、どちらも長さに比例する時間で探す
const URL_IN_TEXT = /(?:[a-z][a-z0-9+.-]{0,30}:\/\/|www\.)[\x21-\x7e]*/gi;
const TRAILING = new Set(".,;:!?'\"`*_~()<>[]{}|\\");

/** 平文の中の、条件を外れた URL を替える */
export function cleanText(text: string): string {
  return text.replace(URL_IN_TEXT, (found) => {
    let end = found.length;
    while (end > 0 && TRAILING.has(found.charAt(end - 1))) end -= 1;
    return isAllowedUrl(found.slice(0, end)) ? found : `${HIDDEN_URL}${found.slice(end)}`;
  });
}

const parse = (markdown: string): Root => fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
const write = (tree: Root): string => toMarkdown(tree, { extensions: [gfmToMarkdown()] }).trimEnd();

const textNode = (value: string): Text => ({ type: "text", value });
const textOf = (node: Nodes): string => ("value" in node ? node.value : "children" in node ? (node.children as Nodes[]).map(textOf).join("") : "");

// 段落を子に持てる節。生の HTML をこの下で文字に変えるときは段落に包む
const BLOCK_PARENTS: ReadonlySet<Nodes["type"]> = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);

const cleanOptional = (value: string | null | undefined): string | null => (value == null ? null : cleanText(value));

// 生の HTML は文字に変える。描くものによって URL と読む属性が違う
function cleanHtml(value: string, parent: Nodes): Nodes[] {
  const text = textNode(cleanText(value));
  return BLOCK_PARENTS.has(parent.type) ? [{ type: "paragraph", children: [text] }] : [text];
}

// 表示の文字は残す。表示が URL そのものなら、替えた文字だけにする
function cleanLink(node: Extract<Nodes, { type: "link" }>): Nodes[] {
  if (isAllowedUrl(node.url)) return [{ ...node, title: null }];
  const label = textOf(node);
  return label === "" || label.includes(HIDDEN_URL) ? [textNode(HIDDEN_URL)] : [...(node.children as PhrasingContent[]), textNode(`（${HIDDEN_URL}）`)];
}

function cleanImage(node: Extract<Nodes, { type: "image" }>): Nodes[] {
  const alt = cleanText(node.alt ?? "");
  return isAllowedUrl(node.url) ? [{ ...node, title: null, alt }] : [textNode(`${alt}（${HIDDEN_URL}）`)];
}

function cleanNode(node: Nodes, parent: Nodes): Nodes[] {
  if ("children" in node) (node as { children: Nodes[] }).children = (node.children as Nodes[]).flatMap((child) => cleanNode(child, node));
  switch (node.type) {
    case "html":
      return cleanHtml(node.value, parent);
    case "text":
    case "inlineCode":
      return [{ ...node, value: cleanText(node.value) }];
    case "code":
      return [{ ...node, value: cleanText(node.value), lang: cleanOptional(node.lang), meta: cleanOptional(node.meta) }];
    case "link":
      return cleanLink(node);
    case "image":
      return cleanImage(node);
    case "imageReference":
      return [{ ...node, alt: cleanText(node.alt ?? "") }];
    case "definition":
      return isAllowedUrl(node.url) ? [{ ...node, title: null }] : [];
    default:
      return [node];
  }
}

const cleanOnce = (markdown: string): string => {
  const tree = parse(markdown);
  return write({ ...tree, children: tree.children.flatMap((child) => cleanNode(child, tree)) as Root["children"] });
};

const PASSES = 4;

/** Markdown の中の、条件を外れた URL を替える。フロントと同じ解釈で取り出し、書き戻した文をもう一度読んでも変わらないことまで確かめる */
export function cleanMarkdown(markdown: string): string {
  let text = markdown;
  for (let pass = 0; pass < PASSES; pass += 1) {
    const next = cleanOnce(text);
    if (next === text) return text;
    text = next;
  }
  // 書き戻すたびに読みが変わる文。リンクとして読めないよう、載せない
  return HIDDEN_URL;
}
