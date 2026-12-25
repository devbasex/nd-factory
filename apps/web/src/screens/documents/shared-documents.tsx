import type { ResultOf } from "@nd-factory/contracts/operation";
import { sharedDocumentIdOf } from "@nd-factory/contracts/document-outline";
import { SHARED_DOCUMENTS } from "@nd-factory/contracts/operations";
import { type ReactNode, useCallback, useContext, useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router";
import type { OpNamed, RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { documentsPath, projectSettingsPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { CopyButton } from "../../ui/copy-button.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { TimeNote, TimeText } from "../../ui/time-text.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { type ReadSpec, rowsOf, type ScreenReadView, useScreenRead, valueOf } from "../shared/read.ts";
import type { PickSource } from "./attach-target.ts";
import { DocumentIndex, type DocumentRow, type DocumentSet, documentsOf } from "./document-list.tsx";
import { DocumentRowLink } from "./document-row-link.tsx";
import { DocumentSearch } from "./document-search.tsx";
import { DocumentTabContext, useDocumentLocation } from "./document-url.ts";
import { type DocumentTo, DocumentView, unread, ViewSwitch } from "./document-view.tsx";
import { githubFileUrl } from "./links.ts";
import { DocumentSideContext } from "./side-slot.ts";

// R22 の共有文書（docs/nd-factory/detail/documents.md の「共有文書」）。一覧はいつも最新の版で、開く文書だけ前の版を指せる

type Body = Extract<ResultOf<OpNamed<"documents.get">>, { ok: true }>["item"];
type History = Extract<ResultOf<OpNamed<"documents.history">>, { ok: true }>["item"];
type Reading = Pick<RouteScreenProps<"R22">, "client" | "io"> & { projectId: string };
/** 選んだ要素を添える先を決めるのに使う値 */
type Picking = Pick<PickSource, "self" | "deviceOpening">;

// これより長く直していない文書は「古い文書」に畳む
const OLD_MS = 90 * 24 * 60 * 60_000;

const External = ({ href, children }: { href: string; children: string }) => (
  <a href={href} target="_blank" rel="noopener noreferrer">
    {children}
  </a>
);

// 1 つのファイルで完結しているので、受け取った文字をそのまま保存する
function download({ text, format, path, title }: Body): void {
  const url = URL.createObjectURL(new Blob([text], { type: format === "html" ? "text/html" : "text/markdown" }));
  const link = document.createElement("a");
  link.href = url;
  // ファイルの名前に使えない文字を置き換える
  link.download = `${(title ?? "").replace(/[\\/:*?"<>|\p{Cc}]/gu, "_")}${path.slice(path.lastIndexOf("."))}`;
  link.click();
  URL.revokeObjectURL(url);
}

// 版の選択。current は開いている版のコミットで、消された文書では null
function Versions({ history, current, onChoose }: { history: History; current: Pick<Body, "commit" | "updated_at"> | null; onChoose: (commit: string | null) => void }) {
  const { t, locale, timeZone } = useI18n();
  const timeOf = (iso: string) => formatDateTime(iso, { locale, timeZone });
  const latest = history.versions[0]!;
  const options = history.versions
    .filter((version) => !version.deleted)
    .map(({ commit, committed_at }) => ({ value: commit, label: commit === latest.commit ? t("screens.documents.shared.latest", { time: timeOf(committed_at) }) : timeOf(committed_at) }));
  // 一覧に入らない古い版も、開いている間は選択肢に出す
  if (current === null) options.unshift({ value: "", label: t("screens.documents.shared.pick") });
  else if (!options.some(({ value }) => value === current.commit)) options.push({ value: current.commit, label: current.updated_at === undefined ? current.commit.slice(0, 7) : timeOf(current.updated_at) });
  const choose = (value: string) => {
    if (value !== "") onChoose(value === latest.commit ? null : value);
  };
  return <SelectField label={t("screens.documents.shared.version")} value={current?.commit ?? ""} options={options} onChange={choose} />;
}

type PaneProps = Reading & Picking & { id: string; commit: string | null; paths: ReadonlySet<string> };

function SharedDocument({ client, io, self, deviceOpening, projectId, id, commit, paths }: PaneProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const tab = useContext(DocumentTabContext);
  const source = new URLSearchParams(useDocumentLocation().search).get("view") === "source";
  const version = useMemo(() => (commit === null ? {} : { ref: `commit:${commit}` }), [commit]);
  // 同じ文書の中の行き先は開いている版のまま、ほかの文書は最新の版で開く
  const documentTo = useCallback<DocumentTo>(
    (path, hash = "", view) => {
      const doc = sharedDocumentIdOf(path) ?? id;
      return documentsPath(projectId, { doc, ...(doc === id ? version : {}), ...(view === undefined ? {} : { view }) }, hash);
    },
    [projectId, id, version],
  );
  const spec = useMemo(
    (): ReadSpec<"R22", Body | null> => ({
      reads: [{ op: "documents.get", item: { project_id: projectId, document_id: id, ...(commit === null ? {} : { commit }) } }],
      projectId,
      offline: "unreadable",
      returnTo: documentsPath(projectId, { doc: id, ...version }),
      select: (parts) => (parts["documents.get"] ?? null) as Body | null,
    }),
    [projectId, id, commit, version],
  );
  const historySpec = useMemo(
    (): ReadSpec<"R22", History | null> => ({
      reads: [{ op: "documents.history", item: { project_id: projectId, document_id: id } }],
      projectId,
      offline: "unreadable",
      returnTo: documentsPath(projectId, { doc: id, ...version }),
      select: (parts) => (parts["documents.history"] ?? null) as History | null,
    }),
    [projectId, id, version],
  );
  const read = useScreenRead(spec, client, io);
  const historyRead = useScreenRead(historySpec, client, io);
  const body = valueOf(read);
  const history = valueOf(historyRead);
  const name = body === null ? null : (body.title ?? id);
  useEffect(() => {
    if (name !== null) tab?.named(name);
  }, [name]);
  const gone = read.kind === "notFound" || (read.kind === "error" && read.reason === "document_not_found");
  useEffect(() => {
    if (gone) tab?.gone();
  }, [gone]);
  const open = useMemo(() => (body === null ? null : { repository: body.repository, commit: body.commit, path: body.path, paths }), [body, paths]);
  const choose = (next: string | null) => void navigate(documentsPath(projectId, { doc: id, ...(next === null ? {} : { ref: `commit:${next}` }) }));
  const versions =
    history === null ? (historyRead.kind === "error" ? <ErrorNotice code={historyRead.reason ?? "unavailable"} onRetry={historyRead.reload} /> : null) : <Versions history={history} current={body} onChoose={choose} />;

  if (read.kind === "error" && read.reason === "shared_document_deleted") {
    return (
      <section className="nd-docs-note" data-state="deleted">
        <h2>{t("errors.reason.shared_document_deleted")}</h2>
        <p>{t("screens.documents.shared.deletedHelp")}</p>
        {versions}
        {history === null ? null : <External href={`https://github.com/${history.repository}/commits/HEAD/${projectId}/${id}`}>{t("screens.documents.shared.history")}</External>}
      </section>
    );
  }
  if (body === null || open === null || name === null) return unread(read) ?? <Loading />;
  const title = name;
  const latest = history?.versions[0]!.commit;
  // AI が取り出すのは最新の版なので、前の版では要素を選ばせない
  const pickSource =
    latest === body.commit ? { projectId, url: new URL(documentsPath(projectId, { doc: id, ref: `commit:${body.commit}` }), window.location.origin).href, self, device: io.device, deviceOpening } : null;
  return (
    <>
      <h2 className="nd-docs-title">{title}</h2>
      <p className="nd-note nd-docs-version">
        {body.updated_at === undefined ? null : <TimeText iso={body.updated_at} mode="absolute" />}
        <code title={body.commit}>{body.commit.slice(0, 7)}</code>
      </p>
      <div className="nd-docs-actions">
        {versions}
        {body.format === "html" ? <ViewSwitch source={source} onChange={(next) => void navigate(documentTo(body.path, "", next ? "source" : undefined), { replace: true })} /> : null}
        <CopyButton named labelKey="copy.url" text={new URL(documentsPath(projectId, { doc: id }), window.location.origin).href} />
        <Button onClick={() => download(body)}>{t("screens.documents.shared.download")}</Button>
        <External href={githubFileUrl(open, body.path)}>{t("screens.documents.openGithub")}</External>
      </div>
      <p className="nd-note">{t("screens.documents.shared.readers")}</p>
      {latest !== undefined && latest !== body.commit ? (
        <p className="nd-docs-note" role="note">
          <strong>{t("screens.documents.shared.past")}</strong> <Link to={documentsPath(projectId, { doc: id })}>{t("screens.documents.shared.openLatest")}</Link>
        </p>
      ) : null}
      <DocumentView text={body.text} format={body.format} title={title} source={source} open={open} documentTo={documentTo} runnable pickSource={pickSource} />
    </>
  );
}

function Rows({ documents, current, documentTo }: { documents: readonly DocumentRow[]; current: string | null; documentTo: DocumentTo }) {
  return (
    <ul>
      {documents.map(({ path, title, updated_at }) => (
        <li key={path}>
          <DocumentRowLink to={documentTo(path)} className="nd-docs-match" aria-current={sharedDocumentIdOf(path) === current ? "true" : undefined}>
            {title}
            {updated_at === undefined ? null : <TimeNote iso={updated_at} />}
          </DocumentRowLink>
        </li>
      ))}
    </ul>
  );
}

type SharedSet = { read: ScreenReadView<DocumentSet | null>; set: DocumentSet | null; unset: boolean; empty: boolean };

function useSharedSet({ client, io, projectId }: Reading, id: string | null): SharedSet {
  const spec = useMemo(
    (): ReadSpec<"R22", DocumentSet | null> => ({
      reads: [{ op: "documents.list", item: { project_id: projectId, repository: SHARED_DOCUMENTS } }],
      projectId,
      offline: "unreadable",
      returnTo: documentsPath(projectId, id === null ? { repo: SHARED_DOCUMENTS } : { doc: id }),
      select: (parts) => rowsOf<DocumentSet>(parts["documents.list"])[0] ?? null,
    }),
    [projectId, id],
  );
  const read = useScreenRead(spec, client, io);
  const set = valueOf(read);
  return {
    read,
    set,
    unset: read.kind === "error" && read.reason === "shared_document_place_unset",
    // コミットが 1 つも無い置き場は、一覧の行を返さない
    empty: read.kind === "empty" || (set !== null && documentsOf(set).length === 0),
  };
}

type StateProps = { shared: SharedSet; projectId: string };

// 並べる共有文書が無いときの表示。あれば null
function SharedState({ shared: { read, unset, empty }, projectId }: StateProps) {
  const { t } = useI18n();
  if (unset) {
    return (
      <div className="nd-docs-note" data-state="unset">
        <strong>{t("errors.reason.shared_document_place_unset")}</strong>
        <p>{t("screens.documents.shared.unsetHelp")}</p>
        <Link to={projectSettingsPath(projectId)}>{t("screens.documents.shared.settings")}</Link>
      </div>
    );
  }
  return empty ? <p data-state="empty">{t("screens.documents.shared.empty")}</p> : unread(read);
}

type ListProps = Reading & { shared: SharedSet; current: string | null };

// 一覧の「共有文書」の節の中身
function SharedList({ client, io, projectId, shared: { set }, current }: ListProps) {
  const { t, now } = useI18n();
  const documentTo = useCallback<DocumentTo>((path) => documentsPath(projectId, path === "" ? { repo: SHARED_DOCUMENTS } : { doc: sharedDocumentIdOf(path)! }), [projectId]);
  if (set === null) return null;
  const documents = documentsOf(set);
  const isOld = ({ updated_at }: DocumentRow) => updated_at !== undefined && Date.parse(updated_at) < now() - OLD_MS;
  const old = documents.filter(isOld);
  return (
    <>
      <DocumentSearch key={set.commit} client={client} io={io} set={set} source={SHARED_DOCUMENTS} documentTo={documentTo} />
      {set.truncated ? <p className="nd-note" role="note">{t("screens.documents.shared.truncated")}</p> : null}
      {set.untitled === 0 ? null : <p className="nd-note" role="note">{t("screens.documents.shared.untitled", { count: set.untitled })}</p>}
      <Rows documents={documents.filter((document) => !isOld(document))} current={current} documentTo={documentTo} />
      {old.length === 0 ? null : (
        <details open={old.some(({ path }) => sharedDocumentIdOf(path) === current)}>
          <summary>{t("screens.documents.shared.old", { count: old.length })}</summary>
          <Rows documents={old} current={current} documentTo={documentTo} />
        </details>
      )}
    </>
  );
}

type SectionProps = Reading & { current: string | null };

/** 一覧の「共有文書」の節。共有文書の本文を開いていない所で、一覧を自分で読む */
export function SharedSection({ current, ...reading }: SectionProps) {
  const shared = useSharedSet(reading, current);
  return (
    <>
      <SharedState shared={shared} projectId={reading.projectId} />
      <SharedList {...reading} shared={shared} current={current} />
    </>
  );
}

type Props = Reading & Picking & { id: string | null; repositorySection: ReactNode };

/** 共有文書の本文。枠の左の列があれば（640 px 未満）、一覧も出す。repositorySection は一覧の「リポジトリの文書」の節の中身 */
export function SharedDocuments({ client, io, self, deviceOpening, projectId, id, repositorySection }: Props) {
  const { t } = useI18n();
  const params = new URLSearchParams(useDocumentLocation().search);
  const side = useContext(DocumentSideContext);
  // 版は commit:<SHA> だけ。ほかの書き方は API に送り、形の誤りとして断らせる
  const commit = params.get("ref")?.replace(/^commit:/, "") ?? null;
  const shared = useSharedSet({ client, io, projectId }, id);
  const { set, unset } = shared;
  const paths = useMemo(() => new Set(set === null ? [] : documentsOf(set).map(({ path }) => path)), [set]);
  const state = <SharedState shared={shared} projectId={projectId} />;
  // 本文の側に同じ理由を出しているときは、一覧に重ねて出さない
  const section = (
    <>
      {id === null || unset ? null : state}
      <SharedList client={client} io={io} projectId={projectId} shared={shared} current={id} />
    </>
  );
  return (
    <>
      <TopBar title={t("screens.documents.sources.shared")} />
      {side === null ? null : createPortal(<DocumentIndex shared={section} repository={repositorySection} />, side)}
      <div className="nd-docs" data-chosen data-document={id}>
        {id === null ? null : (
          <p className="nd-docs-back">
            <Link to={documentsPath(projectId, { repo: SHARED_DOCUMENTS })}>{t("screens.documents.list.title")}</Link>
          </p>
        )}
        {set?.private === false ? (
          <section className="nd-docs-note" data-tone="failed" role="alert">
            <strong>{t("screens.documents.shared.exposedTitle")}</strong>
            <p>{t("screens.documents.shared.exposed", { repository: set.repository })}</p>
            <External href={`https://github.com/${set.repository}/settings`}>{t("screens.documents.shared.exposedOpen")}</External>
          </section>
        ) : null}
        {id !== null && !unset ? (
          <SharedDocument key={`${id} ${commit}`} client={client} io={io} self={self} deviceOpening={deviceOpening} projectId={projectId} id={id} commit={commit} paths={paths} />
        ) : set === null || paths.size === 0 ? (
          state
        ) : (
          <p>{t("screens.documents.shared.choose")}</p>
        )}
      </div>
    </>
  );
}
