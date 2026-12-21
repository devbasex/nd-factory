import { type ReactNode, useEffect, useMemo } from "react";
import { Link, useLocation } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { PANEL_BODY } from "../../ui/panel-body.ts";
import type { ScreenReadView } from "../shared/read.ts";
import { HtmlFrame, RunnableHtmlFrame } from "./html-frame.tsx";
import { ID_PREFIX, type OpenDocument } from "./links.ts";
import { type Heading, markdownTree } from "./markdown.ts";
import { MarkdownView } from "./markdown-view.tsx";
import { useMedia } from "./media.ts";

// リポジトリの文書と共有文書が共に使う、読めていないときの表示と本文の描画

// 見出しの目次に出す段
const CONTENTS_DEPTH = 3;

// 読めていないときの表示。読めていれば null
export function unread<T>(read: ScreenReadView<T>): ReactNode {
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code={read.reason ?? "unavailable"} onRetry={read.reload} />;
  if (read.kind === "notFound" || read.kind === "held") return <EmptyState kind="notFound" nextTo={routePath("R2")} />;
  if (read.kind === "offline") return <EmptyState kind="offlineNotCached" nextTo={routePath("R2")} />;
  return null;
}

function Contents({ headings, to }: { headings: readonly Heading[]; to: (slug: string) => string }) {
  const { t } = useI18n();
  // 広い画面では本文の右に並べ、初めから開く
  const wide = useMedia("(min-width: 1440px)");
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

type ViewProps = { text: string; format: "markdown" | "html"; title: string; source: boolean; open: OpenDocument; documentTo: DocumentTo; runnable?: boolean };

/** 読み終えた 1 つの文書の本文。runnable は、HTML に「動かす」を出すか */
export function DocumentView({ text, format, title, source, open, documentTo, runnable = false }: ViewProps) {
  const { t } = useI18n();
  const location = useLocation();
  const { path } = open;
  const Frame = runnable ? RunnableHtmlFrame : HtmlFrame;
  const tree = useMemo(() => (format === "html" ? null : markdownTree(text, t("screens.documents.footnotes"))), [text, format, t]);

  // 見出しを指す URL ならその見出しへ、そうでなければ文書の先頭へ送る
  useEffect(() => {
    let slug = location.hash.slice(1);
    try {
      slug = decodeURIComponent(slug);
    } catch {
      // 書き方の崩れた見出しは、そのままの文字で探す
    }
    const target = slug === "" ? null : document.getElementById(`${ID_PREFIX}${slug}`);
    if (target !== null) target.scrollIntoView();
    else if (slug === "") (document.querySelector(PANEL_BODY) ?? window).scrollTo(0, 0);
  }, [path, location.hash, location.key]);

  return (
    <div className="nd-docs-columns">
      {tree === null ? null : <Contents headings={tree.headings} to={(slug) => documentTo(path, slug)} />}
      <article className="nd-document nd-docs-body">
        {tree !== null ? (
          <MarkdownView tree={tree} open={open} documentTo={documentTo} />
        ) : format === "html" && !source ? (
          <Frame key={`${open.commit} ${path}`} html={text} title={title} open={open} documentTo={documentTo} />
        ) : (
          <p className="nd-plain">{text}</p>
        )}
      </article>
    </div>
  );
}
