import type { Nodes, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { createElement, Fragment, type ReactNode } from "react";
import { Link } from "react-router";
import { isMapPath } from "../routes/route-table.ts";

// 資料の本文（信頼しない入力）を、Markdown の構文木の許した節だけから React の要素にする。HTML の文字列は作らない

// リンクの行き先の決まり。どちらも、アプリと同じオリジンで画面マップに合うパスを画面の中の行き先にする。
// app-or-github は外の行き先を https://github.com の下だけにし（オーガナイザーの答えなど）、app-or-https は https: の全体を許す
type LinkPolicy = "app-or-github" | "app-or-https";

export type DocumentBodyProps = { markdown: string; links?: LinkPolicy; origin?: string };

export type ResolvedLink = { kind: "app"; to: string } | { kind: "external"; href: string };

const GITHUB_ORIGIN = "https://github.com";

/** 行き先をアプリのオリジンを基に解析し、決まりに合えば返す。合わなければ null（文字だけを描く） @internal */
export function resolveLink(href: string, policy: LinkPolicy, origin: string): ResolvedLink | null {
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  // 画面の中の行き先は、解析した後のオリジンがアプリと同じで、パスが画面マップに合うものだけ（別のオリジンの同じパスは含めない）。
  // アプリのオリジンの画面マップに無いパスは、外のリンクにもしない
  if (url.origin === new URL(origin).origin) return isMapPath(url.pathname) ? { kind: "app", to: `${url.pathname}${url.search}${url.hash}` } : null;
  if (url.protocol !== "https:") return null;
  return policy === "app-or-https" || url.origin === GITHUB_ORIGIN ? { kind: "external", href: url.href } : null;
}

type Render = (node: Nodes, key: number) => ReactNode;

function link(target: ResolvedLink | null, children: ReactNode, key: number): ReactNode {
  if (target?.kind === "external") {
    return (
      <a key={key} className="nd-inline" href={target.href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }
  if (target?.kind === "app") {
    return (
      <Link key={key} className="nd-inline" to={target.to}>
        {children}
      </Link>
    );
  }
  return <Fragment key={key}>{children}</Fragment>;
}

function table(node: Table, key: number, render: Render): ReactNode {
  const [head, ...body] = node.children;
  const row = (cells: Table["children"][number], tag: "th" | "td", index: number) => (
    <tr key={index}>{cells.children.map((cell, i) => createElement(tag, { key: i }, cell.children.map(render)))}</tr>
  );
  return (
    <div key={key} className="nd-scroll" tabIndex={0}>
      <table>
        {head ? <thead>{row(head, "th", 0)}</thead> : null}
        <tbody>{body.map((cells, i) => row(cells, "td", i))}</tbody>
      </table>
    </div>
  );
}

// 節を要素にする関数。リンクの行き先は resolve で決める
function renderer(resolve: (href: string) => ResolvedLink | null): Render {
  const render: Render = (node, key) => {
    const children = () => ("children" in node ? (node.children as Nodes[]).map(render) : null);
    const element = (tag: string) => createElement(tag, { key }, children());
    switch (node.type) {
      case "text":
        return node.value;
      case "paragraph":
        return element("p");
      case "heading":
        // 画面の題が h1 なので 1 つ下げる
        return element(`h${Math.min(node.depth + 1, 6)}`);
      case "list":
        return element(node.ordered ? "ol" : "ul");
      case "listItem":
        return element("li");
      case "blockquote":
        return element("blockquote");
      case "emphasis":
        return element("em");
      case "strong":
        return element("strong");
      case "break":
        return <br key={key} />;
      case "inlineCode":
        return <code key={key}>{node.value}</code>;
      case "code":
        return (
          <div key={key} className="nd-scroll" tabIndex={0}>
            <pre>
              <code>{node.value}</code>
            </pre>
          </div>
        );
      case "table":
        return table(node, key, render);
      case "link":
        return link(resolve(node.url), children(), key);
      case "image":
      case "imageReference":
        // 外の資源は読まず、代わりの文だけを出す
        return node.alt ?? null;
      case "html":
        return null;
      default:
        return <Fragment key={key}>{children()}</Fragment>;
    }
  };
  return render;
}

// origin はアプリのオリジン。省けば今のページのオリジン
export function DocumentBody({ markdown, links = "app-or-github", origin = window.location.origin }: DocumentBodyProps) {
  const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  return <div className="nd-document">{tree.children.map(renderer((href) => resolveLink(href, links, origin)))}</div>;
}
