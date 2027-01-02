import { REMOVED_HTML_ELEMENTS } from "@nd-factory/contracts/document-outline";
import pickerCode from "virtual:nd-element-picker";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { PollingShownContext } from "../shared/foreground-polling.ts";
import { TO_COMPOSER } from "../local/session-nav.tsx";
import { type PickSource, useAttachTarget } from "./attach-target.ts";
import type { PickedElement } from "./element-pick.ts";
import { ElementPickBar, useElementPick } from "./element-pick-bar.tsx";
import { newNonce } from "./frame-nonce.ts";
import { type DocumentLink, type OpenDocument, resolveDocumentLink } from "./links.ts";

// リポジトリの HTML を、フロントと別の origin の枠の中でそのまま描く（docs/nd-factory/detail/documents.md の「HTML の描き方」）。
// 守りは枠の sandbox と CSP が持つ。要素を外すのとリンクの書き直しは、リンクを働かせるためである

// 枠に許すのは、押したリンクを開くことだけ。allow-scripts・allow-same-origin・allow-forms は付けない
const SANDBOX = "allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation";
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'";
const REMOVED = REMOVED_HTML_ELEMENTS.join(", ");
// 動かす枠（docs/nd-factory/shared-documents.md の「隔離の形」）。中の枠は外の枠の CSP を引き継ぐので、2 枚とも同じ値にする
const LIVE_SANDBOX = "allow-scripts";
const scriptPolicy = (source: string) => `${POLICY}; script-src ${source}`;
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
  for (const element of parsed.querySelectorAll(`${REMOVED}, meta[http-equiv]`)) element.remove();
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

// スクリプトを許す枠に渡す HTML。外の枠が、中の枠がほかのページへ移るのを止める。文書の中のほかへのリンクは外す。
// picker があれば、要素を選ぶ部品を文書のスクリプトより前に入れる
function doubled(html: string, title: string, policy: string, picker: { nonce: string } | null): string {
  const parsed = parse(html);
  prepare(parsed, (href) => (href.startsWith("#") ? { href } : null));
  if (picker !== null) {
    const script = parsed.createElement("script");
    script.setAttribute("nonce", picker.nonce);
    script.textContent = pickerCode;
    parsed.head.prepend(script);
  }
  const outer = parse("<style>html, body, iframe { display: block; box-sizing: border-box; inline-size: 100%; block-size: 100%; margin: 0; border: 0; }</style>");
  const inner = outer.createElement("iframe");
  inner.title = title;
  inner.setAttribute("sandbox", LIVE_SANDBOX);
  inner.setAttribute("srcdoc", sealed(parsed, policy));
  outer.body.append(inner);
  return sealed(outer, policy);
}

/** 動かす枠に渡す HTML。canPick は、動かした状態のまま要素を選べるようにするか @internal */
export const liveHtml = (html: string, title: string, canPick = false): string => doubled(html, title, scriptPolicy("'unsafe-inline'"), canPick ? { nonce: "" } : null);

/** 止めたまま要素を選ぶ枠に渡す HTML。nonce の付いた選ぶ部品だけが動き、文書のスクリプトとイベントの属性は CSP が止める @internal */
export function pickHtml(html: string, title: string): string {
  const nonce = newNonce();
  return doubled(html, title, scriptPolicy(`'nonce-${nonce}'`), { nonce });
}

// 動かすと変わりうる文書か。スクリプトの要素か、イベントの属性を持つ
const hasScript = (html: string) => [...parse(html).querySelectorAll("*")].some((element) => element.localName === "script" || element.getAttributeNames().some((name) => name.startsWith("on")));

/** 取り除く要素があり、表示できない部分のある文書の上に出す注意 */
export function RemovedNote({ html }: { html: string }) {
  const { t } = useI18n();
  const removed = useMemo(() => parse(html).querySelector(REMOVED) !== null, [html]);
  return removed ? <p className="nd-docs-note">{t("screens.documents.removed")}</p> : null;
}

export type HtmlFrameProps = { html: string; title: string; open: OpenDocument; documentTo: DocumentTo };

export function HtmlFrame({ html, title, open, documentTo }: HtmlFrameProps) {
  const content = useMemo(() => frameHtml(html, open, documentTo, window.location.origin), [html, open, documentTo]);
  return <iframe className="nd-docs-html" title={title} sandbox={SANDBOX} referrerPolicy="no-referrer" srcDoc={content} />;
}

/** 止めて開き、「動かす」を押した間だけスクリプトを動かす枠。文書か版を替えるときは、key を替えて止める。source は、要素を選べる版（最新の版）の文書。選べなければ null */
export function RunnableHtmlFrame({ source, ...props }: HtmlFrameProps & { source: PickSource | null }) {
  const { html, title } = props;
  const { t } = useI18n();
  const isPickOn = useContext(FeatureFlagsContext).get("element_pick") === true;
  const canPick = isPickOn && source !== null;
  const [live, setLive] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const pick = useElementPick(frame, canPick);
  const { picking, stop } = pick;
  const target = useAttachTarget(canPick ? source : null);
  const navigate = useNavigate();
  // 添える先が無いまま「要素を選ぶ」を押したか。理由は、添えられるようになったら消す
  const [refused, setRefused] = useState(false);
  // パネルの配置でほかのタブを選んでいる間は、見えないまま動かさない。戻っても、もう一度押すまで止めておく
  const shown = useContext(PollingShownContext);
  useEffect(() => {
    if (shown) return;
    setLive(false);
    stop();
  }, [shown, stop]);
  const runnable = useMemo(() => hasScript(html), [html]);
  // 動かしている間に選び始めても、枠を替えない。出した状態のまま選べる
  const mode = live ? "live" : picking ? "pick" : "still";
  const content = useMemo(() => (mode === "live" ? liveHtml(html, title, isPickOn) : mode === "pick" ? pickHtml(html, title) : null), [mode, html, title, isPickOn]);
  if (!runnable && !canPick) return <HtmlFrame {...props} />;
  // 長い題だけを縮めて「動いています」を残せるように、題の前と後ろの文を分ける
  const [before, after] = t("screens.documents.live.running", { title: "\n" }).split("\n");
  const startPicking = () => {
    setRefused(target.refusal !== null);
    if (target.refusal === null) pick.start();
  };
  const attach = ({ selector, text, width, height, frame_width }: PickedElement, more: boolean) => {
    if (source === null || target.talk === null) return;
    target.put((last) => [...last, { document: source.url, title, selector, text, width, height, frame_width, running: live }]);
    if (more) return pick.again();
    stop();
    void navigate(target.talk.path, { state: TO_COMPOSER });
  };
  return (
    <>
      <div className="nd-docs-note nd-docs-live" data-live={live}>
        {runnable ? (
          <>
            <p role="status">{live ? <strong className="nd-docs-running">{before}<span>{title}</span>{after}</strong> : t("screens.documents.live.caution")}</p>
            {/* 選んでいる間に動かし方を替えると、選んだものが消える */}
            <Button disabled={picking} onClick={() => setLive(!live)}>{t(live ? "screens.documents.live.stop" : "screens.documents.live.start")}</Button>
          </>
        ) : null}
        {canPick ? <Button ref={pick.button} aria-pressed={picking} onClick={picking ? pick.cancel : startPicking}>{t("screens.documents.pick.start")}</Button> : null}
      </div>
      {refused && !picking && target.refusal !== null ? <p className="nd-docs-note" role="alert">{t(target.refusal)}</p> : null}
      {live ? <p className="nd-note">{t("screens.documents.live.runningHelp")}</p> : null}
      {content === null ? <HtmlFrame {...props} /> : <iframe key={mode} ref={frame} className="nd-docs-html" title={title} sandbox={LIVE_SANDBOX} referrerPolicy="no-referrer" srcDoc={content} />}
      {picking ? <ElementPickBar pick={pick} target={target} attach={attach} /> : null}
    </>
  );
}
