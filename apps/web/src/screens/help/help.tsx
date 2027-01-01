import { helpKey } from "@nd-factory/contracts/help";
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, NavigationType, useLocation, useNavigationType } from "react-router";
import { catalog, images, page } from "virtual:nd-help";
import { serviceVersion } from "../../app/service-version.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { helpPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { PANEL_BODY, placeIn, type ReadingPlace, returnTo } from "../../ui/panel-body.ts";
import { TopBar } from "../../ui/top-bar.tsx";
import { Contents, useWideBody } from "../documents/document-view.tsx";
import { ID_PREFIX } from "../documents/id-prefix.ts";
import { MarkdownView } from "../documents/markdown-view.tsx";
import { markdownTree } from "../documents/markdown.ts";
import { decoded, relativeTarget } from "../documents/repo-path.ts";
import { wordsOf } from "../frame/search-candidates.ts";
import { type BodiesState, bodyOf, loadBody, textsOf, useBodies } from "./bodies.ts";
import { type HelpEntry, helpLinks, helpSections, type HelpSection } from "./catalog.ts";
import { excerptOf, findHelp, type HelpPart, helpParts, markWords } from "./search.ts";

// ヘルプの目次と文書（R30。docs/nd-factory/help.md の「開き方」）。ヘルプのパネルと、サインインの前の 1 枚のページの、どちらにも同じ中身を出す。
// 文書は組み立てのときに入れたもので、API を呼ばない

const AUDIENCES: Record<HelpEntry["audience"], MessageKey | null> = { user: null, operator: "help.audience.operator", contributor: "help.audience.contributor" };

// 目次と文書ごとの、読んでいた位置。「戻る」と、目次へ戻るリンクで戻す
const places = new Map<string, ReadingPlace>();
const BACK = { helpBack: true } as const;
const isBack = (state: unknown): boolean => (state as Partial<typeof BACK> | null)?.helpBack === true;

/** 文書を替えたら、見出しか先頭へ送る。前に読んだ所へ戻ったら、読んでいた位置へ送る。本文を読み終える（ready）までは、送らず、位置も覚えない */
function useReadingPlace(content: RefObject<HTMLElement | null>, ready: boolean): void {
  const { pathname, hash, key, state } = useLocation();
  const type = useNavigationType();
  const first = useRef(true);
  useLayoutEffect(() => {
    if (!ready) return;
    const at = `${pathname}${hash}`;
    // パネルではその中の欄が、1 つずつ出す幅とサインインの前ではページがスクロールする
    const box = (): Element | null => (content.current?.isConnected === true ? (content.current.closest(PANEL_BODY) ?? document.scrollingElement) : null);
    const onScroll = ({ target }: Event) => {
      const now = box();
      if (now !== null && (target === now || (target === document && now === document.scrollingElement))) places.set(at, placeIn(now));
    };
    const kept = type !== NavigationType.Push || isBack(state) ? places.get(at) : undefined;
    const slug = decoded(hash.slice(1));
    const heading = slug === "" ? undefined : [...(content.current?.querySelectorAll("[id]") ?? [])].find(({ id }) => id === `${ID_PREFIX}${slug}`);
    const now = box();
    if (kept !== undefined) {
      if (now !== null) returnTo(kept, now);
    } else if (heading !== undefined) heading.scrollIntoView();
    else if (type === NavigationType.Push) now?.scrollTo(0, 0);
    // 押したリンクが消えたら、キーボードの位置を見失わないよう本文へ移す
    if (!first.current && document.activeElement === document.body) content.current?.closest("main")?.focus({ preventScroll: true });
    first.current = false;
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", onScroll, { capture: true });
  }, [pathname, hash, key, ready]);
}

function Tags({ entry }: { entry: HelpEntry }) {
  const { t } = useI18n();
  const audience = AUDIENCES[entry.audience];
  return (
    <>
      <span className="nd-help-tag">{entry.repository === undefined ? t("app.name") : "NDF"}</span>
      {audience === null ? null : <span className="nd-help-tag">{t(audience)}</span>}
    </>
  );
}

function HelpContentsList({ sections, missing }: { sections: readonly HelpSection[]; missing: boolean }) {
  const { t } = useI18n();
  const first = sections.flatMap(({ entries }) => entries).find((entry) => entry.first);
  return (
    <>
      <TopBar title={t("routes.help.title")} description={t("help.lead")} />
      {missing ? (
        <p role="status" className="nd-docs-note">
          {t("help.missing")}
        </p>
      ) : null}
      {first === undefined ? null : (
        <Link className="nd-help-first" to={helpPath(first.id)}>
          <span className="nd-note">{t("help.first")}</span>
          <b>{first.title}</b>
          <span>{first.summary}</span>
        </Link>
      )}
      {sections
        .filter(({ entries, external }) => entries.length + external.length > 0)
        .map(({ id, name, entries, external }) => (
          <section key={id} data-section={id}>
            <h2>{name}</h2>
            {external.length === 0 ? null : <p className="nd-note">{t("help.externalNote")}</p>}
            <ul className="nd-help-rows">
              {entries.map((entry) => (
                <li key={entry.id}>
                  <Link to={helpPath(entry.id)} data-help={entry.id}>
                    <b>{entry.title}</b> <Tags entry={entry} />
                    <span className="nd-note">{entry.summary}</span>
                  </Link>
                </li>
              ))}
              {external.map(({ url, title, summary }) => (
                <li key={url}>
                  <a href={url} target="_blank" rel="noopener noreferrer">
                    <b>{title} ↗</b>
                    <span className="nd-note">{summary}</span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
        ))}
    </>
  );
}

/** 本文を読み終えるまでと、読めなかったときの表示 */
function BodiesWaiting({ failed, retry }: BodiesState) {
  return failed ? <ErrorNotice code="unavailable" onRetry={retry} /> : <Loading />;
}

// 検索で見る本文。文書は組み立てのときに決まるので、読み終えた後に 1 回だけそろえる
const searchedParts = new Map<string, readonly HelpPart[]>();
function partsOf(id: string): readonly HelpPart[] {
  const parts = searchedParts.get(id) ?? helpParts(textsOf(id));
  searchedParts.set(id, parts);
  return parts;
}

/**
 * 検索で見る本文を、ヘルプを開いている間に 1 本ずつ読んでそろえておく。全部を一度にそろえると、入力が止まって見える。
 * 返すのは、全部をそろえ終えたか。enabled が偽の間はそろえない
 */
function usePreparedParts(entries: readonly HelpEntry[], enabled = true): boolean {
  const [, setPrepared] = useState<readonly HelpEntry[]>();
  const ready = entries.every(({ id }) => searchedParts.has(id));
  useEffect(() => {
    if (ready || !enabled) return;
    let live = true;
    const prepare = async () => {
      for (const { id } of entries) {
        if (searchedParts.has(id)) continue;
        await loadBody(id);
        await new Promise((resolve) => setTimeout(resolve));
        if (!live) return;
        partsOf(id);
      }
      setPrepared(entries);
    };
    // 読めなければ、先に作るのをやめる。検索と文書は、要るときに読み直し、読めないことを出す
    prepare().catch(() => undefined);
    return () => {
      live = false;
    };
  }, [entries, enabled, ready]);
  return ready;
}

/** text は欄の文字、query は絞っている語。変換の途中の文字は text にだけ入る */
type Search = { text: string; query: string };
const NO_SEARCH: Search = { text: "", query: "" };

function SearchField({ input, search, onSearch }: { input: RefObject<HTMLInputElement | null>; search: Search; onSearch: (search: Search) => void }) {
  const { t } = useI18n();
  return (
    <input
      ref={input}
      type="search"
      autoComplete="off"
      maxLength={200}
      aria-label={t("help.search.label")}
      placeholder={t("help.search.label")}
      value={search.text}
      onChange={({ target: { value }, nativeEvent }) => onSearch({ text: value, query: (nativeEvent as InputEvent).isComposing ? search.query : value })}
      onCompositionEnd={({ currentTarget: { value } }) => onSearch({ text: value, query: value })}
    />
  );
}

function Marked({ text, words }: { text: string; words: readonly string[] }) {
  return markWords(text, words).map((piece, at) => (piece.hit ? <mark key={at}>{piece.text}</mark> : piece.text));
}

type ResultsProps = { entries: readonly HelpEntry[]; query: string; onClear: () => void };

/** 絞った結果。まだ読んでいない本文を当たりから落とさないよう、全部の本文がそろい、検索で見る形にし終えてから探す */
function HelpResults(props: ResultsProps) {
  const { t } = useI18n();
  const { entries } = props;
  const all = useBodies(useMemo(() => entries.map(({ id }) => id), [entries]));
  const prepared = usePreparedParts(entries, all.ready);
  return (
    <>
      <TopBar title={t("routes.help.title")} />
      {prepared ? <HelpHits {...props} /> : <BodiesWaiting {...all} />}
    </>
  );
}

function HelpHits({ entries, query, onClear }: ResultsProps) {
  const { t } = useI18n();
  const words = wordsOf(query);
  const hits = useMemo(() => findHelp(entries, partsOf, query), [entries, query]);
  return (
    <>
      <p role="status" className="nd-note">
        {hits.length === 0 ? t("help.search.none", { query: query.trim() }) : t("help.search.count", { count: hits.length })}
      </p>
      {hits.length === 0 ? <Button onClick={onClear}>{t("help.search.contents")}</Button> : null}
      <ul className="nd-help-rows">
        {hits.map(({ entry, part }) => (
          <li key={entry.id}>
            <Link to={helpPath(entry.id, part?.slug)} data-help={entry.id}>
              <b>
                <Marked text={entry.title} words={words} />
              </b>{" "}
              <Tags entry={entry} />
              {part === undefined ? (
                <span className="nd-note">
                  <Marked text={entry.summary} words={words} />
                </span>
              ) : (
                <>
                  {part.slug === undefined ? null : (
                    <span className="nd-help-heading">
                      <Marked text={part.heading.text} words={words} />
                    </span>
                  )}
                  <span className="nd-note">
                    <Marked text={excerptOf(part.body.text, words)} words={words} />
                  </span>
                </>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}

const commitOf = (entry: HelpEntry): string => (entry.repository === undefined ? serviceVersion()?.commit || "main" : page.source.commit);

function HelpBody({ entry, entries }: { entry: HelpEntry; entries: readonly HelpEntry[] }) {
  const { t } = useI18n();
  const columns = useRef<HTMLDivElement>(null);
  const wide = useWideBody(columns);
  const commit = commitOf(entry);
  const text = bodyOf(entry.id);
  const tree = useMemo(() => markdownTree(text, t("screens.documents.footnotes"), true), [text, t]);
  const resolve = useMemo(() => helpLinks(entry, entries, commit, window.location.origin), [entry, entries, commit]);
  const imageUrl = useMemo(
    () => (src: string) => {
      const path = relativeTarget(entry.path, src)?.path;
      return path === undefined ? undefined : images[helpKey({ repository: entry.repository, path })];
    },
    [entry],
  );
  const open = useMemo(() => ({ repository: "", commit, path: entry.path, paths: new Set<string>() }), [entry, commit]);
  const documentTo = useMemo(() => (_path: string, hash = "") => helpPath(entry.id, hash), [entry]);
  return (
    <div className="nd-docs-columns" ref={columns} data-wide={wide}>
      {tree === null ? null : <Contents wide={wide} headings={tree.headings} to={(slug) => helpPath(entry.id, slug)} />}
      <article className="nd-document nd-docs-body" lang="ja">
        {tree === null ? <p className="nd-plain">{text}</p> : <MarkdownView tree={tree} open={open} documentTo={documentTo} resolve={resolve} imageUrl={imageUrl} />}
      </article>
    </div>
  );
}

function HelpDocument({ entry, entries, body }: { entry: HelpEntry; entries: readonly HelpEntry[]; body: BodiesState }) {
  const { t, locale } = useI18n();
  const version = entry.repository === undefined ? `${t("app.name")} ${serviceVersion()?.version ?? ""}`.trim() : `NDF ${page.source.tag.replace(/^ndf--v/, "")}`;
  const at = entries.indexOf(entry);
  const steps = [
    { other: entries[at - 1], label: t("help.previous") },
    { other: entries[at + 1], label: t("help.next") },
  ];
  return (
    <>
      <TopBar title={entry.title} description={t("help.version", { version })} />
      {AUDIENCES[entry.audience] === null ? null : (
        <p>
          <Tags entry={entry} />
        </p>
      )}
      {locale === "ja" ? null : <p className="nd-docs-note">{t("help.japaneseOnly")}</p>}
      {body.ready ? <HelpBody entry={entry} entries={entries} /> : <BodiesWaiting {...body} />}
      <nav className="nd-help-steps" aria-label={t("help.steps")}>
        {steps.map(({ other, label }) =>
          other === undefined ? null : (
            <Link key={other.id} to={helpPath(other.id)}>
              {label}: {other.title}
            </Link>
          ),
        )}
      </nav>
    </>
  );
}

/** ヘルプの中身。documentId は URL の文書で、無ければ目次を出す。exit は、右上に出す閉じる・サインインへ戻るの操作。640 px 以上のパネルではタブの「×」で閉じるので渡さない */
export function HelpScreen({ documentId, exit }: { documentId: string | undefined; exit: ReactNode }) {
  const { t, locale } = useI18n();
  const content = useRef<HTMLDivElement>(null);
  const sections = useMemo(() => helpSections({ catalog, page }, locale), [locale]);
  const entries = useMemo(() => sections.flatMap((section) => section.entries), [sections]);
  const entry = entries.find(({ id }) => id === documentId);
  // 文書から目次へ戻っても語が残るよう、目次の外で持つ
  const [search, setSearch] = useState(NO_SEARCH);
  const input = useRef<HTMLInputElement>(null);
  const body = useBodies(useMemo(() => (entry === undefined ? [] : [entry.id]), [entry]));
  useReadingPlace(content, body.ready);
  usePreparedParts(entries);
  const clear = () => {
    setSearch(NO_SEARCH);
    input.current?.focus();
  };
  const contents = wordsOf(search.query).length === 0 ? <HelpContentsList sections={sections} missing={documentId !== undefined} /> : <HelpResults entries={entries} query={search.query} onClear={clear} />;
  return (
    <div className="nd-help" data-state="rows" ref={content}>
      <div className="nd-help-bar">
        {entry === undefined ? (
          <SearchField input={input} search={search} onSearch={setSearch} />
        ) : (
          <Link className="nd-button" to={helpPath()} state={BACK} data-help-back>
            {t("help.back")}
          </Link>
        )}
        {exit}
      </div>
      {entry === undefined ? contents : <HelpDocument key={entry.id} entry={entry} entries={entries} body={body} />}
    </div>
  );
}
