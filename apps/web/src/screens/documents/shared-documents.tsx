import type { ResultOf } from "@nd-factory/contracts/operation";
import { sharedDocumentIdOf } from "@nd-factory/contracts/document-outline";
import { SHARED_DOCUMENTS } from "@nd-factory/contracts/operations";
import { useCallback, useContext, useMemo } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate, useSearchParams } from "react-router";
import type { OpNamed, RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { documentsPath, projectSettingsPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { CopyButton } from "../../ui/copy-button.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { type DocumentRow, type DocumentSet, documentsOf, ListHead } from "./document-list.tsx";
import { DocumentSearch } from "./document-search.tsx";
import { type DocumentTo, DocumentView, unread, ViewSwitch } from "./document-view.tsx";
import { githubFileUrl } from "./links.ts";
import { DocumentSideContext } from "./side-slot.ts";

// R22 の共有文書（docs/nd-factory/detail/documents.md の「共有文書」）。一覧はいつも最新の版で、開く文書だけ前の版を指せる

type Body = Extract<ResultOf<OpNamed<"documents.get">>, { ok: true }>["item"];
type History = Extract<ResultOf<OpNamed<"documents.history">>, { ok: true }>["item"];
type Reading = Pick<RouteScreenProps<"R22">, "client" | "io"> & { projectId: string };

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

type PaneProps = Reading & { id: string; commit: string | null; paths: ReadonlySet<string> };

function SharedDocument({ client, io, projectId, id, commit, paths }: PaneProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const source = params.get("view") === "source";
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
  if (body === null || open === null) return unread(read) ?? <Loading />;
  const title = body.title ?? id;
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
      {history !== null && history.versions[0]!.commit !== body.commit ? (
        <p className="nd-docs-note" role="note">
          <strong>{t("screens.documents.shared.past")}</strong> <Link to={documentsPath(projectId, { doc: id })}>{t("screens.documents.shared.openLatest")}</Link>
        </p>
      ) : null}
      <DocumentView text={body.text} format={body.format} title={title} source={source} open={open} documentTo={documentTo} runnable />
    </>
  );
}

function Rows({ documents, current, documentTo }: { documents: readonly DocumentRow[]; current: string | null; documentTo: DocumentTo }) {
  return (
    <ul>
      {documents.map(({ path, title, updated_at }) => (
        <li key={path}>
          <Link to={documentTo(path)} className="nd-docs-match" aria-current={sharedDocumentIdOf(path) === current ? "page" : undefined}>
            {title}
            {updated_at === undefined ? null : (
              <span className="nd-note">
                <TimeText iso={updated_at} mode="relative" />
              </span>
            )}
          </Link>
        </li>
      ))}
    </ul>
  );
}

type ListProps = Reading & { set: DocumentSet; current: string | null; documentTo: DocumentTo };

function SharedList({ client, io, set, current, documentTo }: ListProps) {
  const { t, now } = useI18n();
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

type Props = Reading & { teamId: string | null; id: string | null };

export function SharedDocuments({ client, io, projectId, teamId, id }: Props) {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const side = useContext(DocumentSideContext);
  // 版は commit:<SHA> だけ。ほかの書き方は API に送り、形の誤りとして断らせる
  const commit = params.get("ref")?.replace(/^commit:/, "") ?? null;
  const listPath = documentsPath(projectId, { repo: SHARED_DOCUMENTS });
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
  const paths = useMemo(() => new Set(set === null ? [] : documentsOf(set).map(({ path }) => path)), [set]);
  const documentTo = useCallback<DocumentTo>((path) => documentsPath(projectId, path === "" ? { repo: SHARED_DOCUMENTS } : { doc: sharedDocumentIdOf(path)! }), [projectId]);
  const unset = read.kind === "error" && read.reason === "shared_document_place_unset";
  // コミットが 1 つも無い置き場は、一覧の行を返さない
  const empty = read.kind === "empty" || (set !== null && paths.size === 0);
  const list = (
    <nav className="nd-docs-list" aria-label={t("screens.documents.list.title")}>
      <ListHead projectId={projectId} shared />
      {set === null ? (id === null || unset || empty ? null : unread(read)) : <SharedList client={client} io={io} projectId={projectId} set={set} current={id} documentTo={documentTo} />}
    </nav>
  );
  return (
    <>
      <TopBar title={t("screens.documents.sources.shared")} />
      {side === null ? null : createPortal(list, side)}
      <div className="nd-docs" data-chosen data-document={id}>
        {id === null ? null : (
          <p className="nd-docs-back">
            <Link to={listPath}>{t("screens.documents.list.title")}</Link>
          </p>
        )}
        {set?.private === false ? (
          <section className="nd-docs-note" data-tone="failed" role="alert">
            <strong>{t("screens.documents.shared.exposedTitle")}</strong>
            <p>{t("screens.documents.shared.exposed", { repository: set.repository })}</p>
            <External href={`https://github.com/${set.repository}/settings`}>{t("screens.documents.shared.exposedOpen")}</External>
          </section>
        ) : null}
        {unset ? (
          <section className="nd-docs-note" data-state="unset">
            <h2>{t("errors.reason.shared_document_place_unset")}</h2>
            <p>{t("screens.documents.shared.unsetHelp")}</p>
            {teamId === null ? null : <Link to={projectSettingsPath(teamId, projectId)}>{t("screens.documents.shared.settings")}</Link>}
          </section>
        ) : id !== null ? (
          <SharedDocument key={`${id} ${commit}`} client={client} io={io} projectId={projectId} id={id} commit={commit} paths={paths} />
        ) : empty ? (
          <p data-state="empty">{t("screens.documents.shared.empty")}</p>
        ) : set === null ? (
          unread(read)
        ) : (
          <p>{t("screens.documents.shared.choose")}</p>
        )}
      </div>
    </>
  );
}
