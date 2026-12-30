import { REDACTED } from "@nd-factory/contracts/secret-shapes";
import type { Code, Image, ImageReference, ListItem, Nodes, Root, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { createElement, Fragment, type ReactNode } from "react";
import { Link } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { isMapPath } from "../routes/route-table.ts";
import { CopyButton } from "./copy-button.tsx";
import { useExternalLink } from "./external-link.ts";

// 資料の本文（信頼しない入力）を、Markdown の構文木の許した節だけから React の要素にする。HTML の文字列は作らない

// リンクの行き先の決まり。どちらも、アプリと同じオリジンでルートマップに合うパスをフロントの中の行き先にする。
// app-or-github は外の行き先を https://github.com の下だけにし（オーガナイザーの答えなど）、app-or-https は https: の全体を許す。
// app-or-https-confirm は手元の会話（R17）の決まりで、手元のマシンのホストを外した https: を、押すと許可されたドメインのほかは確認のダイアログを挟んで開く
// app-or-web-confirm は承認と問い合わせの資料の決まりで、http: と手元のマシンのホストも、押すと確認を挟んで開く。GitHub はそのまま開く（#3491）
type LinkPolicy = "app-or-github" | "app-or-https" | "app-or-https-confirm" | "app-or-web-confirm";

/**
 * 文の中の語をリンクにする関数が返す、ただの文字かリンクの並び。行き先も resolveLink の決まりを通す。
 * lead があれば、語の代わりに lead を出し、その横に label（無ければ語）でリンクを出す。node は、行き先と開き方を自分で決める部品（番号のリンク）をそのまま出す
 */
type AutoLinkPart = string | { text: string; url: string; lead?: ReactNode; label?: string } | { node: ReactNode };
type AutoLink = (text: string) => readonly AutoLinkPart[];

// autolink を渡すと、文の節（コードとリンクの中を除く）の語をリンクにする。trackerUrl はチケットの管理先の URL で、その下のチケットだけは http: も開ける（#2359）
export type DocumentBodyProps = { markdown: string; links?: LinkPolicy; origin?: string; copyCode?: boolean; autolink?: AutoLink; trackerUrl?: string | null };

export type ResolvedLink = { kind: "app"; to: string } | { kind: "external"; href: string } | { kind: "confirm"; href: string } | { kind: "hidden" };

// Markdown の書き戻しで、伏せた印が % の形になることがある
const HIDDEN_MARKS = [REDACTED, encodeURI(REDACTED)];

/** 伏せた印の入った URL か。開いても別の所を指すので、リンクにしない（#3491） */
export const isHiddenUrl = (url: string): boolean => HIDDEN_MARKS.some((mark) => url.includes(mark));

const GITHUB_ORIGIN = "https://github.com";

// 手元のマシンを指すホスト。確認を挟んでも開かせない（手元のサービスへの要求になり得る）
function isLocalHost(hostname: string): boolean {
  const host = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
}

/** 行き先をアプリのオリジンを基に解析し、決まりに合えば返す。合わなければ null（文字だけを描く）。http: は、trackerUrl の下のチケットと、app-or-web-confirm だけに許す */
export function resolveLink(href: string, policy: LinkPolicy, origin: string, trackerUrl: string | null = null): ResolvedLink | null {
  if (policy === "app-or-web-confirm" && isHiddenUrl(href)) return { kind: "hidden" };
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  // フロントの中の行き先は、解析した後のオリジンがアプリと同じで、パスがルートマップに合うものだけ（別のオリジンの同じパスは含めない）。
  // アプリのオリジンのルートマップに無いパスは、外のリンクにもしない
  if (url.origin === new URL(origin).origin) return isMapPath(url.pathname) ? { kind: "app", to: `${url.pathname}${url.search}${url.hash}` } : null;
  const isTicket = trackerUrl !== null && href.startsWith(`${trackerUrl}/issues/`);
  if (policy === "app-or-web-confirm" && (url.protocol === "https:" || url.protocol === "http:")) return { kind: url.origin === GITHUB_ORIGIN ? "external" : "confirm", href: url.href };
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isTicket)) return null;
  if (policy === "app-or-https-confirm") return isLocalHost(url.hostname) ? null : { kind: "confirm", href: url.href };
  return policy === "app-or-https" || url.origin === GITHUB_ORIGIN ? { kind: "external", href: url.href } : null;
}

type Render = (node: Nodes, key: number) => ReactNode;

/** 伏せた値が入っていて、開けない理由 */
function HiddenLinkNote() {
  return useI18n().t("local.ask.hiddenUrl");
}

/** 決めた行き先のリンク。行き先が null なら文字だけを描く。確認を挟む行き先は onFollow（external-link.ts の follow）に任せる */
export function link(target: ResolvedLink | null, children: ReactNode, key: number, onFollow: (href: string) => void): ReactNode {
  if (target?.kind === "hidden") {
    return (
      <span key={key}>
        {children}
        <HiddenLinkNote />
      </span>
    );
  }
  if (target?.kind === "confirm") {
    // href を持たせない。新しいタブで開くのは、確認の後か、許可されたドメインのときだけ
    return (
      <button key={key} type="button" className="nd-inline nd-link-button" onClick={() => onFollow(target.href)}>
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

// チェックリストの項目の印。見た目は文書ビューアの印と同じで（styles/choice-fields.css の .task-list-item）、押しても変わらない
function TaskMark({ checked }: { checked: boolean }) {
  const { t } = useI18n();
  return <input type="checkbox" checked={checked} disabled aria-label={t(checked ? "task.done" : "task.open")} />;
}

// リストの項目。チェックリストの項目には、文と同じ行に並ぶように、最初の段落（構文の決まりで必ずある）の頭に印を置く
function listItem(node: ListItem, key: number, render: Render): ReactNode {
  const [head, ...rest] = node.children;
  if (typeof node.checked !== "boolean" || head?.type !== "paragraph") return <li key={key}>{node.children.map(render)}</li>;
  return (
    <li key={key} className="task-list-item">
      <p>
        <TaskMark checked={node.checked} /> {head.children.map(render)}
      </p>
      {rest.map(render)}
    </li>
  );
}

// 文の節を、autolink の分けたとおりに文字とリンクにする
function linkedText(value: string, key: number, autolink: AutoLink, resolve: (href: string) => ResolvedLink | null, onFollow: (href: string) => void): ReactNode {
  const parts = autolink(value);
  if (parts.length === 1 && typeof parts[0] === "string") return parts[0];
  return (
    <Fragment key={key}>
      {parts.map((part, i) => {
        if (typeof part === "string") return part;
        if ("node" in part) return <Fragment key={i}>{part.node}</Fragment>;
        if (part.lead === undefined) return link(resolve(part.url), part.text, i, onFollow);
        return (
          <Fragment key={i}>
            {part.lead} {link(resolve(part.url), part.label ?? part.text, 0, onFollow)}
          </Fragment>
        );
      })}
    </Fragment>
  );
}

function codeBlock(node: Code, key: number, copyCode: boolean): ReactNode {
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
}

type RenderOptions = { resolve: (href: string) => ResolvedLink | null; onFollow: (href: string) => void; copyCode: boolean; autolink: AutoLink | null };

// 節の種類ごとの描き方が使うもの。inLink はリンクの中の文の描き方で、もう一度リンクにしない
type Drawing = RenderOptions & { render: Render; inLink: Render };

const childrenOf = (node: Nodes, render: Render): ReactNode => ("children" in node ? (node.children as Nodes[]).map(render) : null);
const elementOf =
  (tag: string) =>
  (node: Nodes, key: number, { render }: Drawing): ReactNode =>
    createElement(tag, { key }, childrenOf(node, render));
// 外の資源は読まず、代わりの文だけを出す
const altOf = (node: Image | ImageReference): ReactNode => node.alt ?? null;

// 許した節の描き方。ここに無い節は、中の節だけを描く
const DRAW: { readonly [T in Nodes["type"]]?: (node: Extract<Nodes, { type: T }>, key: number, drawing: Drawing) => ReactNode } = {
  text: (node, key, { autolink, resolve, onFollow }) => (autolink === null ? node.value : linkedText(node.value, key, autolink, resolve, onFollow)),
  paragraph: elementOf("p"),
  // ページの題が h1 なので 1 つ下げる
  heading: (node, key, drawing) => elementOf(`h${Math.min(node.depth + 1, 6)}`)(node, key, drawing),
  list: (node, key, drawing) =>
    node.ordered ? (
      <ol key={key} start={node.start ?? undefined}>
        {childrenOf(node, drawing.render)}
      </ol>
    ) : (
      elementOf("ul")(node, key, drawing)
    ),
  listItem: (node, key, { render }) => listItem(node, key, render),
  blockquote: elementOf("blockquote"),
  emphasis: elementOf("em"),
  strong: elementOf("strong"),
  break: (_node, key) => <br key={key} />,
  inlineCode: (node, key) => <code key={key}>{node.value}</code>,
  code: (node, key, { copyCode }) => codeBlock(node, key, copyCode),
  table: (node, key, { render }) => table(node, key, render),
  link: (node, key, { inLink, resolve, onFollow }) => link(resolve(node.url), node.children.map(inLink), key, onFollow),
  // 書いた人が付けたリンクなので、中の番号を別の行き先のリンクにしない
  linkReference: (node, key, { inLink }) => <Fragment key={key}>{node.children.map(inLink)}</Fragment>,
  image: altOf,
  imageReference: altOf,
  html: () => null,
};

// 節を要素にする関数。リンクの行き先は resolve で決める
function renderer(options: RenderOptions): Render {
  const render: Render = (node, key) => {
    const draw = DRAW[node.type] as ((node: Nodes, key: number, drawing: Drawing) => ReactNode) | undefined;
    return draw === undefined ? <Fragment key={key}>{childrenOf(node, render)}</Fragment> : draw(node, key, drawing);
  };
  const drawing: Drawing = { ...options, render, inLink: options.autolink === null ? render : renderer({ ...options, autolink: null }) };
  return render;
}

// origin はアプリのオリジン。省けば今のページのオリジン。copyCode を渡すと、コードのブロックにコピーのボタンを置く
export function DocumentBody({ markdown, links = "app-or-github", origin = window.location.origin, copyCode = false, autolink, trackerUrl = null }: DocumentBodyProps) {
  const { follow, dialog } = useExternalLink();
  const tree = parseMarkdown(markdown);
  return (
    <div className="nd-document">
      {tree === null ? (
        // 解析が投げたときは、文をそのまま文字で出す
        <p className="nd-plain">{markdown}</p>
      ) : (
        tree.children.map(renderer({ resolve: (href) => resolveLink(href, links, origin, trackerUrl), onFollow: follow, copyCode, autolink: autolink ?? null }))
      )}
      {dialog}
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
