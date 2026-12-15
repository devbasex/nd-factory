import type { Nodes, Root, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { createElement, Fragment, type ReactNode, useState } from "react";
import { Link } from "react-router";
import { isMapPath } from "../routes/route-table.ts";
import { CopyButton } from "./copy-button.tsx";
import { ExternalLinkDialog } from "./external-link-dialog.tsx";

// 資料の本文（信頼しない入力）を、Markdown の構文木の許した節だけから React の要素にする。HTML の文字列は作らない

// リンクの行き先の決まり。どちらも、アプリと同じオリジンで画面マップに合うパスを画面の中の行き先にする。
// app-or-github は外の行き先を https://github.com の下だけにし（オーガナイザーの答えなど）、app-or-https は https: の全体を許す。
// app-or-https-confirm は手元の会話（R17）の決まりで、手元のマシンのホストを外した https: を、押すと確認のダイアログを挟んで開く
type LinkPolicy = "app-or-github" | "app-or-https" | "app-or-https-confirm";

/** 文の中の語をリンクにする関数が返す、ただの文字かリンクの並び。行き先も resolveLink の決まりを通す */
export type AutoLinkPart = string | { text: string; url: string };
type AutoLink = (text: string) => readonly AutoLinkPart[];

// autolink を渡すと、文の節（コードとリンクの中を除く）の語をリンクにする
export type DocumentBodyProps = { markdown: string; links?: LinkPolicy; origin?: string; copyCode?: boolean; autolink?: AutoLink };

export type ResolvedLink = { kind: "app"; to: string } | { kind: "external"; href: string } | { kind: "confirm"; href: string };

const GITHUB_ORIGIN = "https://github.com";

// 手元のマシンを指すホスト。確認を挟んでも開かせない（手元のサービスへの要求になり得る）
function isLocalHost(hostname: string): boolean {
  const host = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
}

/** 行き先をアプリのオリジンを基に解析し、決まりに合えば返す。合わなければ null（文字だけを描く） */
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
  if (policy === "app-or-https-confirm") return isLocalHost(url.hostname) ? null : { kind: "confirm", href: url.href };
  return policy === "app-or-https" || url.origin === GITHUB_ORIGIN ? { kind: "external", href: url.href } : null;
}

type Render = (node: Nodes, key: number) => ReactNode;

function link(target: ResolvedLink | null, children: ReactNode, key: number, onConfirm: (href: string) => void): ReactNode {
  if (target?.kind === "confirm") {
    // href を持たせない。ここで開くのは確認のダイアログだけで、新しいタブは確認の後にだけ開く
    return (
      <button key={key} type="button" className="nd-inline nd-link-button" onClick={() => onConfirm(target.href)}>
        {children}
      </button>
    );
  }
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

// 文の節を、autolink の分けたとおりに文字とリンクにする
function linkedText(value: string, key: number, autolink: AutoLink, resolve: (href: string) => ResolvedLink | null, onConfirm: (href: string) => void): ReactNode {
  const parts = autolink(value);
  if (parts.length === 1 && typeof parts[0] === "string") return parts[0];
  return <Fragment key={key}>{parts.map((part, i) => (typeof part === "string" ? part : link(resolve(part.url), part.text, i, onConfirm)))}</Fragment>;
}

// 節を要素にする関数。リンクの行き先は resolve で決める
function renderer(resolve: (href: string) => ResolvedLink | null, onConfirm: (href: string) => void, copyCode: boolean, autolink: AutoLink | null = null): Render {
  // リンクの中の文は、もう一度リンクにしない
  const plain = autolink === null ? null : renderer(resolve, onConfirm, copyCode);
  const render: Render = (node, key) => {
    const children = () => ("children" in node ? (node.children as Nodes[]).map(render) : null);
    const element = (tag: string) => createElement(tag, { key }, children());
    switch (node.type) {
      case "text":
        return autolink === null ? node.value : linkedText(node.value, key, autolink, resolve, onConfirm);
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
          <div key={key} className="nd-code-block">
            {copyCode ? (
              <div className="nd-code-head">
                <span>{node.lang}</span>
                <CopyButton text={node.value} labelKey="copy.code" />
              </div>
            ) : null}
            <div className="nd-scroll" tabIndex={0}>
              <pre>
                <code>{node.value}</code>
              </pre>
            </div>
          </div>
        );
      case "table":
        return table(node, key, render);
      case "link":
        return link(resolve(node.url), plain === null ? children() : node.children.map(plain), key, onConfirm);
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

// origin はアプリのオリジン。省けば今のページのオリジン。copyCode を渡すと、コードのブロックにコピーのボタンを置く
export function DocumentBody({ markdown, links = "app-or-github", origin = window.location.origin, copyCode = false, autolink }: DocumentBodyProps) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const tree = parseMarkdown(markdown);
  return (
    <div className="nd-document">
      {tree === null ? (
        // 解析が投げたときは、文をそのまま文字で出す
        <p className="nd-plain">{markdown}</p>
      ) : (
        tree.children.map(renderer((href) => resolveLink(href, links, origin), setConfirming, copyCode, autolink ?? null))
      )}
      {confirming === null ? null : <ExternalLinkDialog href={confirming} onClose={() => setConfirming(null)} />}
    </div>
  );
}

/** Markdown を構文木にする。解析が投げたら null */
export function parseMarkdown(markdown: string): Root | null {
  try {
    return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  } catch {
    return null;
  }
}
