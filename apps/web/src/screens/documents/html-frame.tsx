import { useMemo } from "react";
import { type DocumentLink, type OpenDocument, resolveDocumentLink } from "./links.ts";

// リポジトリの HTML を、画面と別の origin の枠の中でそのまま描く（docs/nd-factory/detail/documents.md の「HTML の描き方」）。
// 守りは枠の sandbox と CSP が持つ。要素を外すのとリンクの書き直しは、リンクを働かせるためである

// 枠に許すのは、押したリンクを開くことだけ。allow-scripts・allow-same-origin・allow-forms は付けない
const SANDBOX = "allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation";
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'";
const REMOVED = "script, base, meta[http-equiv], iframe, frame, object, embed";
const XLINK = "http://www.w3.org/1999/xlink";

type DocumentTo = (path: string, hash: string) => string;

// 枠の中のリンクの属性。画面の中の行き先は画面の全体で、外の行き先は新しいタブで開く。開いてはならない行き先は null
function attributesOf(target: DocumentLink | null, open: OpenDocument, documentTo: DocumentTo, origin: string): Record<string, string> | null {
  switch (target?.kind) {
    case "anchor":
      return { href: `#${encodeURIComponent(target.hash)}` };
    case "document":
      if (target.path === open.path && target.hash !== "") return { href: `#${encodeURIComponent(target.hash)}` };
      return { href: new URL(documentTo(target.path, target.hash), origin).href, target: "_top" };
    case "app":
      return { href: new URL(target.to, origin).href, target: "_top" };
    case "external":
    case "confirm":
      return { href: target.href, target: "_blank", rel: "noopener noreferrer" };
    default:
      return null;
  }
}

/** 枠に渡す HTML。先頭に CSP と base を足し、リンクを書き直す @internal */
export function frameHtml(html: string, open: OpenDocument, documentTo: DocumentTo, origin: string): string {
  // DOMParser の文書は、スクリプトを動かさず、外の資源も読まない
  const parsed = new DOMParser().parseFromString(html, "text/html");
  for (const element of parsed.querySelectorAll(REMOVED)) element.remove();
  for (const link of parsed.querySelectorAll("a, area")) {
    const href = link.getAttribute("href") ?? link.getAttributeNS(XLINK, "href");
    for (const name of ["href", "target", "rel", "ping", "download"]) link.removeAttribute(name);
    link.removeAttributeNS(XLINK, "href");
    const attributes = href === null ? null : attributesOf(resolveDocumentLink(href.trim(), open, origin), open, documentTo, origin);
    for (const [name, value] of Object.entries(attributes ?? {})) link.setAttribute(name, value);
  }
  const policy = parsed.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = POLICY;
  // base が無いと、文書の中の目次を押したときに、枠の中で nd-factory の画面が開く
  const base = parsed.createElement("base");
  base.setAttribute("href", "about:srcdoc");
  parsed.head.prepend(policy, base);
  return `<!doctype html>${parsed.documentElement.outerHTML}`;
}

export type HtmlFrameProps = { html: string; title: string; open: OpenDocument; documentTo: DocumentTo };

export function HtmlFrame({ html, title, open, documentTo }: HtmlFrameProps) {
  const content = useMemo(() => frameHtml(html, open, documentTo, window.location.origin), [html, open, documentTo]);
  return <iframe className="nd-docs-html" title={title} sandbox={SANDBOX} referrerPolicy="no-referrer" srcDoc={content} />;
}
