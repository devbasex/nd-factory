import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { PANEL_BODY } from "../../ui/panel-body.ts";
import { CapacityNote } from "../shared/capacity-note.tsx";
import type { ScreenReadView } from "../shared/read.ts";
import type { PickSource } from "./attach-target.ts";
import { useDocumentLocation } from "./document-url.ts";
import { HtmlFrame, RemovedNote, RunnableHtmlFrame } from "./html-frame.tsx";
import { ID_PREFIX } from "./id-prefix.ts";
import type { OpenDocument } from "./links.ts";
import { type Heading, markdownTree } from "./markdown.ts";
import { MarkdownView } from "./markdown-view.tsx";

// リポジトリの文書と共有文書が共に使う、読めていないときの表示と本文の描画

// 見出しの目次に出す段
const CONTENTS_DEPTH = 3;
// 目次を本文の右に並べる、本文の欄の幅（px）。欄は、パネルを並べると画面の幅より狭い
const WIDE_BODY = 1100;

// 本文の欄に、目次を右に並べる幅があるか
export function useWideBody(place: RefObject<HTMLElement | null>): boolean {
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const body = place.current?.closest(".nd-body");
    if (body == null || typeof ResizeObserver === "undefined") return;
    // 選んでいないタブは文書から外れて幅が 0 になるので、前の値を保つ
    const measure = () => {
      if (body.clientWidth > 0) setWide(body.clientWidth >= WIDE_BODY);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [place]);
  return wide;
}

// 読めていないときの表示。読めていれば null
export function unread<T>(read: ScreenReadView<T>): ReactNode {
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") {
    return (
      <>
        <ErrorNotice code={read.reason ?? "unavailable"} onRetry={read.reload} />
        {read.capacity === undefined ? null : <CapacityNote capacity={read.capacity} />}
      </>
    );
  }
  if (read.kind === "notFound" || read.kind === "held") return <EmptyState kind="notFound" nextTo={routePath("R2")} />;
  if (read.kind === "offline") return <EmptyState kind="offlineNotCached" nextTo={routePath("R2")} />;
  return null;
}

export function Contents({ headings, to, wide }: { headings: readonly Heading[]; to: (slug: string) => string; wide: boolean }) {
  const { t } = useI18n();
  const shown = headings.filter((heading) => heading.depth <= CONTENTS_DEPTH);
  if (shown.length < 2) return null;
  return (
    <details key={String(wide)} className="nd-docs-contents" open={wide}>
      <summary>{t("screens.documents.contents")}</summary>
      <ul>
        {shown.map((heading) => (
          <li key={heading.slug} data-depth={heading.depth}>
            <Link to={to(heading.slug)}>{heading.text}</Link>
          </li>
        ))}
      </ul>
    </details>
  );
}

// HTML の文書を、描いて読むかソースで読むか
export function ViewSwitch({ source, onChange }: { source: boolean; onChange: (source: boolean) => void }) {
  const { t } = useI18n();
  return (
    <div className="nd-modes nd-docs-view" role="group" aria-label={t("screens.documents.view.label")}>
      {[false, true].map((value) => (
        <button key={String(value)} type="button" aria-pressed={value === source} onClick={() => onChange(value)}>
          {t(value ? "screens.documents.view.source" : "screens.documents.view.rendered")}
        </button>
      ))}
    </div>
  );
}

export type DocumentTo = (path: string, hash?: string, view?: "source") => string;

type ViewProps = { text: string; format: "markdown" | "html"; title: string; source: boolean; open: OpenDocument; documentTo: DocumentTo; runnable?: boolean; pickSource?: PickSource | null };

/** 読み終えた 1 つの文書の本文。runnable は、HTML に「動かす」を出すか。pickSource は、その HTML の要素を選べる版なら、その文書 */
export function DocumentView({ text, format, title, source, open, documentTo, runnable = false, pickSource = null }: ViewProps) {
  const { t } = useI18n();
  const location = useDocumentLocation();
  const { path } = open;
  const columns = useRef<HTMLDivElement>(null);
  const wide = useWideBody(columns);
  const frame = { html: text, title, open, documentTo };
  const frameKey = `${open.commit} ${path}`;
  const tree = useMemo(() => (format === "html" ? null : markdownTree(text, t("screens.documents.footnotes"))), [text, format, t]);

  // 見出しを指す URL ならその見出しへ、そうでなければ文書の先頭へ送る
  useEffect(() => {
    let slug = location.hash.slice(1);
    try {
      slug = decodeURIComponent(slug);
    } catch {
      // 書き方の崩れた見出しは、そのままの文字で探す
    }
    // 並べたほかの文書にも同じ見出しがありうるので、この文書の中だけを探し、この文書の欄だけを送る
    const target = slug === "" ? undefined : [...(columns.current?.querySelectorAll("[id]") ?? [])].find((element) => element.id === `${ID_PREFIX}${slug}`);
    if (target !== undefined) target.scrollIntoView();
    else if (slug === "") (columns.current?.closest(PANEL_BODY) ?? window).scrollTo(0, 0);
  }, [path, location.hash, location.key]);

  return (
    <div className="nd-docs-columns" ref={columns} data-wide={wide}>
      {tree === null ? null : <Contents wide={wide} headings={tree.headings} to={(slug) => documentTo(path, slug)} />}
      <article className="nd-document nd-docs-body">
        {tree !== null ? (
          <MarkdownView tree={tree} open={open} documentTo={documentTo} />
        ) : format === "html" && !source ? (
          <>
            <RemovedNote html={text} />
            {runnable ? <RunnableHtmlFrame key={frameKey} {...frame} source={pickSource} /> : <HtmlFrame key={frameKey} {...frame} />}
          </>
        ) : (
          <p className="nd-plain">{text}</p>
        )}
      </article>
    </div>
  );
}
