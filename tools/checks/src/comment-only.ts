/**
 * ファイルの前後の中身を構文で比べ、変わったのがコメントと空白だけかを決める（#2031。設計は docs/nd-factory/detail/ci-e2e.md の「e2e に関わらない Pull Request」）。
 *
 * 文字列の中の `//` や `/*` をコメントと取り違えないよう、TypeScript は構文木を、CSS は字句を比べる。
 * 決められないファイル（種類を知らない・解析できない）は「コメントだけではない」とする。
 */

import { extname } from "node:path";

import postcss from "postcss";
import ts from "typescript";

/** 中身を、コメントと意味の無い空白を除いた文字列にする。同じ文字列なら、同じコードである。解析できなければ例外 */
type Normalize = (path: string, text: string) => string;

/** コメントの形でも、束ねる道具・JSX の変換・起動の仕方を変える指示。変われば、コードが変わったと数える */
const DIRECTIVES = /^#!.*|@vite-ignore|[@#]__[A-Z_]+__|@jsx\w*.*/g;

type Tree = [kind: ts.SyntaxKind, content: string | Tree[]];

/** 出力に出ない JSX の子（改行を含む空白だけの文字と、コメントだけの `{}`）か */
function isEmptyJsxChild(node: ts.Node): boolean {
  if (ts.isJsxText(node)) return node.containsOnlyTriviaWhiteSpaces;
  return ts.isJsxExpression(node) && node.expression === undefined && !ts.isJsxAttribute(node.parent);
}

function treeOf(node: ts.Node, source: ts.SourceFile): Tree {
  // JSX の文字は、前後の空白も表示に出る
  if (ts.isJsxText(node)) return [node.kind, node.getFullText(source)];
  const children = node.getChildren(source).filter((child) => !ts.isJSDoc(child) && !isEmptyJsxChild(child));
  return [node.kind, children.length === 0 ? node.getText(source) : children.map((child) => treeOf(child, source))];
}

const normalizeTypeScript: Normalize = (path, text) => {
  const { diagnostics = [] } = ts.transpileModule(text, { fileName: path, reportDiagnostics: true, compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext } });
  if (diagnostics.length > 0) throw new Error(`${path} を TypeScript として解析できない`);
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true);
  return JSON.stringify([text.match(DIRECTIVES), treeOf(source, source)]);
};

/** CSS の、そのまま残す字句（文字列・引用符の無い url・エスケープ）か、空白とコメントの続き（`gap`） */
const CSS_PIECE = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|url\(\s*[^\s"')][^)]*\)|\\[\s\S]|(?<gap>(?:\s|\/\*[\s\S]*?\*\/)+)/gi;

/** 前後の空白に意味が無い CSS の区切りか。ファイルの端（空文字）も含む */
const isCssEdge = (char: string): boolean => char === "" || "{};".includes(char);

const normalizeCss: Normalize = (path, text) => {
  postcss.parse(text, { from: path });
  return text.replace(CSS_PIECE, (piece: string, gap: string | undefined, offset: number) => {
    if (gap === undefined) return piece;
    if (isCssEdge(text.charAt(offset - 1)) || isCssEdge(text.charAt(offset + piece.length))) return "";
    // 空白の無いコメントは字句を分けるだけで、子孫を選ぶ空白にはならない
    return /\s/.test(gap.replace(/\/\*[\s\S]*?\*\//g, "")) ? " " : "/**/";
  });
};

/** 比べ方を知っている種類。ここに無い種類は決められない */
const NORMALIZERS: Readonly<Record<string, Normalize>> = {
  ".ts": normalizeTypeScript,
  ".tsx": normalizeTypeScript,
  ".css": normalizeCss,
};

/** `before` から `after` への変更が、コメントと空白だけか。決められなければ false */
export function isCommentOnly(path: string, before: string, after: string): boolean {
  const normalize = NORMALIZERS[extname(path)];
  // U+FFFD は UTF-8 として読めなかった所にも入り、元の値を比べられない
  if (normalize === undefined || `${before}${after}`.includes("\uFFFD")) return false;
  try {
    return normalize(path, before) === normalize(path, after);
  } catch {
    return false;
  }
}
