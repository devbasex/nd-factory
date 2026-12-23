import { useContext, useEffect, useMemo, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { PollingShownContext } from "../shared/foreground-polling.ts";
import { type DocumentLink, type OpenDocument, resolveDocumentLink } from "./links.ts";

// リポジトリの HTML を、フロントと別の origin の枠の中でそのまま描く（docs/nd-factory/detail/documents.md の「HTML の描き方」）。
// 守りは枠の sandbox と CSP が持つ。要素を外すのとリンクの書き直しは、リンクを働かせるためである

// 枠に許すのは、押したリンクを開くことだけ。allow-scripts・allow-same-origin・allow-forms は付けない
const SANDBOX = "allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation";
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'";
const REMOVED = "base, meta[http-equiv], iframe, frame, object, embed";
// 動かす枠（docs/nd-factory/shared-documents.md の「隔離の形」）。中の枠は外の枠の CSP を引き継ぐので、2 枚とも同じ値にする
const LIVE_SANDBOX = "allow-scripts";
const LIVE_POLICY = `${POLICY}; script-src 'unsafe-inline'`;
const XLINK = "http://www.w3.org/1999/xlink";

type DocumentTo = (path: string, hash: string) => string;

// 枠の中のリンクの属性。フロントの中の行き先はフロントの全体で、外の行き先は新しいタブで開く。開いてはならない行き先は null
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

// DOMParser の文書は、スクリプトを動かさず、外の資源も読まない
const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");

// 枠の中で働かない要素を外し、リンクの属性を付け直す
function prepare(parsed: Document, attributesFor: (href: string) => Record<string, string> | null): void {
  for (const element of parsed.querySelectorAll(REMOVED)) element.remove();
  for (const link of parsed.querySelectorAll("a, area")) {
    const href = link.getAttribute("href") ?? link.getAttributeNS(XLINK, "href");
    for (const name of ["href", "target", "rel", "ping", "download"]) link.removeAttribute(name);
    link.removeAttributeNS(XLINK, "href");
    const attributes = href === null ? null : attributesFor(href.trim());
    for (const [name, value] of Object.entries(attributes ?? {})) link.setAttribute(name, value);
  }
}

// 先頭に CSP と base を足し、枠に渡す文字にする
function sealed(parsed: Document, content: string): string {
  const policy = parsed.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = content;
  // base が無いと、文書の中の目次を押したときに、枠の中で nd-factory のフロントが開く
  const base = parsed.createElement("base");
  base.setAttribute("href", "about:srcdoc");
  parsed.head.prepend(policy, base);
  return `<!doctype html>${parsed.documentElement.outerHTML}`;
}

/** 止めた枠に渡す HTML。リンクを書き直す @internal */
export function frameHtml(html: string, open: OpenDocument, documentTo: DocumentTo, origin: string): string {
  const parsed = parse(html);
  for (const script of parsed.querySelectorAll("script")) script.remove();
  prepare(parsed, (href) => attributesOf(resolveDocumentLink(href, open, origin), open, documentTo, origin));
  return sealed(parsed, POLICY);
}

/** 動かす枠に渡す HTML。外の枠が、中の枠がほかのページへ移るのを止める。文書の中のほかへのリンクは外す @internal */
export function liveHtml(html: string, title: string): string {
  const parsed = parse(html);
  prepare(parsed, (href) => (href.startsWith("#") ? { href } : null));
  const outer = parse("<style>html, body, iframe { display: block; box-sizing: border-box; inline-size: 100%; block-size: 100%; margin: 0; border: 0; }</style>");
  const inner = outer.createElement("iframe");
  inner.title = title;
  inner.setAttribute("sandbox", LIVE_SANDBOX);
  inner.setAttribute("srcdoc", sealed(parsed, LIVE_POLICY));
  outer.body.append(inner);
  return sealed(outer, LIVE_POLICY);
}

// 動かすと変わりうる文書か。スクリプトの要素か、イベントの属性を持つ
const hasScript = (html: string) => [...parse(html).querySelectorAll("*")].some((element) => element.localName === "script" || element.getAttributeNames().some((name) => name.startsWith("on")));

export type HtmlFrameProps = { html: string; title: string; open: OpenDocument; documentTo: DocumentTo };

export function HtmlFrame({ html, title, open, documentTo }: HtmlFrameProps) {
  const content = useMemo(() => frameHtml(html, open, documentTo, window.location.origin), [html, open, documentTo]);
  return <iframe className="nd-docs-html" title={title} sandbox={SANDBOX} referrerPolicy="no-referrer" srcDoc={content} />;
}

/** 止めて開き、「動かす」を押した間だけスクリプトを動かす枠。文書か版を替えるときは、key を替えて止める */
export function RunnableHtmlFrame(props: HtmlFrameProps) {
  const { html, title } = props;
  const { t } = useI18n();
  const [live, setLive] = useState(false);
  // パネルの配置でほかのタブを選んでいる間は、見えないまま動かさない。戻っても、もう一度押すまで止めておく
  const shown = useContext(PollingShownContext);
  useEffect(() => {
    if (!shown) setLive(false);
  }, [shown]);
  const runnable = useMemo(() => hasScript(html), [html]);
  const content = useMemo(() => (live ? liveHtml(html, title) : null), [live, html, title]);
  if (!runnable) return <HtmlFrame {...props} />;
  return (
    <>
      <div className="nd-docs-note nd-docs-live" data-live={live}>
        <p role="status">{live ? <strong>{t("screens.documents.live.running", { title })}</strong> : t("screens.documents.live.caution")}</p>
        <Button onClick={() => setLive(!live)}>{t(live ? "screens.documents.live.stop" : "screens.documents.live.start")}</Button>
      </div>
      {live ? <p className="nd-note">{t("screens.documents.live.runningHelp")}</p> : null}
      {content === null ? <HtmlFrame {...props} /> : <iframe className="nd-docs-html" title={title} sandbox={LIVE_SANDBOX} referrerPolicy="no-referrer" srcDoc={content} />}
    </>
  );
}
