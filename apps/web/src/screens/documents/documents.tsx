import type { ResultOf } from "@nd-factory/contracts/operation";
import { SHARED_DOCUMENTS } from "@nd-factory/contracts/operations";
import { useCallback, useContext, useMemo } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import type { ListRow, OpNamed, RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { documentsPath, routePath } from "../../routes/route-table.ts";
import { EmptyState } from "../../ui/empty-state.tsx";
import { CopyButton } from "../../ui/copy-button.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { DocumentList, type DocumentRow, type DocumentSet, documentsOf } from "./document-list.tsx";
import { tagOf } from "./document-ref.tsx";
import { type DocumentTo, DocumentView, unread, ViewSwitch } from "./document-view.tsx";
import { githubFileUrl } from "./links.ts";
import { SharedDocuments } from "./shared-documents.tsx";
import { DocumentSideContext } from "./side-slot.ts";

// R22 プロジェクトの文書（docs/nd-factory/detail/documents.md）。文書の一覧は枠の左の列に、本文は画面に描く

type Repository = ListRow<"repositories.list">;
type Body = Extract<ResultOf<OpNamed<"documents.get">>, { ok: true }>["item"];
type ScreenProps = RouteScreenProps<"R22">;

type PaneProps = Pick<ScreenProps, "client" | "io"> & { projectId: string; set: DocumentSet; documentRef: string | null; current: DocumentRow; chosen: boolean; documentTo: DocumentTo };

function DocumentPane({ client, io, projectId, set, documentRef, current, chosen, documentTo }: PaneProps) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const source = new URLSearchParams(location.search).get("view") === "source";
  const { repository, commit } = set;
  const pull = set.pull_request?.number;
  const { path } = current;
  const spec = useMemo(
    (): ReadSpec<"R22", Body | null> => ({
      reads: [{ op: "documents.get", item: { project_id: projectId, repository, commit, path, ...(pull === undefined ? {} : { pull_request: pull }) } }],
      projectId,
      offline: "unreadable",
      returnTo: documentTo(path),
      select: (parts) => (parts["documents.get"] ?? null) as Body | null,
    }),
    [projectId, repository, commit, pull, path, documentTo],
  );
  const read = useScreenRead(spec, client, io);
  // 開く文書を替えた直後は、前の文書の本文がまだ残っている
  const value = valueOf(read);
  const body = value?.path === path ? value : null;
  const documents = useMemo(() => documentsOf(set), [set]);
  const open = useMemo(() => ({ repository, commit, path, paths: new Set(documents.map((d) => d.path)) }), [repository, commit, path, documents]);

  const index = documents.findIndex((d) => d.path === path);
  const neighbors = [["previous", documents[index - 1]], ["next", documents[index + 1]]] as const;
  const versionName = set.branch ?? (pull === undefined ? tagOf(documentRef) : `Pull Request #${pull}`);
  const refused = read.kind === "error" && (read.reason === "document_too_large" || read.reason === "document_not_text");
  return (
    <div className="nd-docs" data-state="rows" data-document={path} data-chosen={chosen}>
      <p className="nd-docs-back">
        <Link to={documentsPath(projectId, { repo: repository, ...(documentRef === null ? {} : { ref: documentRef }) })}>{t("screens.documents.list.title")}</Link>
      </p>
      <p className="nd-note nd-docs-version">
        <span>{repository}</span>
        {versionName === null ? null : <span>{versionName}</span>}
        <code title={commit}>{commit.slice(0, 7)}</code>
        <TimeText iso={set.committed_at} mode="absolute" />
        <a href={githubFileUrl(set, path)} target="_blank" rel="noopener noreferrer">{path}</a>
        {/* 人へ渡すときは、本文を写すか GitHub から取る。nd-factory は文書を人に送らない */}
        {body === null ? null : <CopyButton named labelKey="copy.document" text={body.text} />}
      </p>
      {set.pull_request?.from_fork === true ? (
        <p className="nd-note" role="note">
          {t("screens.documents.fromFork")}
        </p>
      ) : null}
      {body?.format === "html" ? <ViewSwitch source={source} onChange={(next) => void navigate(documentTo(path, "", next ? "source" : undefined), { replace: true })} /> : null}
      {body === null ? (
        <>
          {unread(read) ?? <Loading />}
          {refused ? <a href={githubFileUrl(set, path)} target="_blank" rel="noopener noreferrer">{t("screens.documents.openGithub")}</a> : null}
        </>
      ) : (
        <DocumentView text={body.text} format={body.format} title={current.title} source={source} open={open} documentTo={documentTo} />
      )}
      <nav className="nd-docs-neighbors" aria-label={t("screens.documents.neighbors")}>
        {neighbors.map(([key, neighbor]) =>
          neighbor === undefined ? <span key={key} /> : (
            <Link key={key} to={documentTo(neighbor.path)} rel={key === "next" ? "next" : "prev"}>
              <span className="nd-note">{t(`screens.documents.${key}`)}</span>
              {neighbor.title}
            </Link>
          ),
        )}
      </nav>
    </div>
  );
}

type RepositoryProps = Pick<ScreenProps, "client" | "io"> & { projectId: string; repository: string; repositories: readonly string[]; documentRef: string | null };

function RepositoryDocuments({ client, io, projectId, repository, repositories, documentRef }: RepositoryProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const side = useContext(DocumentSideContext);
  const version = useMemo(() => ({ repo: repository, ...(documentRef === null ? {} : { ref: documentRef }) }), [repository, documentRef]);
  const documentTo = useCallback<DocumentTo>(
    (path, hash = "", view) => documentsPath(projectId, { ...version, ...(path === "" ? {} : { path }), ...(view === undefined ? {} : { view }) }, hash),
    [projectId, version],
  );
  const spec = useMemo(
    (): ReadSpec<"R22", DocumentSet | null> => ({
      reads: [{ op: "documents.list", item: { project_id: projectId, repository, ...(documentRef === null ? {} : { ref: documentRef }) } }],
      projectId,
      offline: "unreadable",
      returnTo: documentsPath(projectId, version),
      select: (parts) => rowsOf<DocumentSet>(parts["documents.list"])[0] ?? null,
    }),
    [projectId, repository, documentRef, version],
  );
  const read = useScreenRead(spec, client, io);
  const set = valueOf(read);
  const documents = set === null ? [] : documentsOf(set);
  const asked = params.get("path");
  // Pull Request の版は、その Pull Request が変えた文書を先に開く
  const current = asked === null ? (documents.find((d) => d.changed) ?? documents[0]) : documents.find((d) => d.path === asked);
  const list = (
    <DocumentList
      projectId={projectId}
      client={client}
      io={io}
      repositories={repositories}
      repository={repository}
      onRepository={(next) => void navigate(documentsPath(projectId, { repo: next }))}
      documentRef={documentRef}
      // 同じ文書を、選んだ版で読み続ける
      onRef={(ref) => void navigate(documentsPath(projectId, { repo: repository, ...(ref === null ? {} : { ref }), ...(asked === null ? {} : { path: asked }) }))}
      set={set}
      current={current?.path ?? null}
      documentTo={documentTo}
    />
  );
  return (
    <>
      {side === null ? null : createPortal(list, side)}
      {set === null ? (
        <>
          {unread(read) ?? <Loading />}
          {read.kind === "error" && documentRef !== null ? <Link to={documentsPath(projectId, { repo: repository })}>{t("screens.documents.ref.openDefault")}</Link> : null}
        </>
      ) : current !== undefined ? (
        <DocumentPane client={client} io={io} projectId={projectId} set={set} documentRef={documentRef} current={current} chosen={asked !== null} documentTo={documentTo} />
      ) : asked !== null ? (
        <>
          <ErrorNotice code="document_not_found" />
          <Link to={documentsPath(projectId, version)}>{t("screens.documents.openFirst")}</Link>
        </>
      ) : (
        <p data-state="empty">{t("screens.documents.empty")}</p>
      )}
    </>
  );
}

function RepositoriesOfProject({ client, io, projectId }: Pick<ScreenProps, "client" | "io"> & { projectId: string }) {
  const { t } = useI18n();
  const [search] = useSearchParams();
  const spec = useMemo(
    (): ReadSpec<"R22", Repository[]> => ({
      reads: [{ op: "repositories.list", item: { project_id: projectId }, pages: "all" }],
      projectId,
      offline: "unreadable",
      returnTo: documentsPath(projectId, {}),
      select: (parts) => rowsOf<Repository>(parts["repositories.list"]).filter((r) => r.project_id === projectId),
    }),
    [projectId],
  );
  const read = useScreenRead(spec, client, io);
  const rows = valueOf(read);
  const names = [...(rows ?? [])].sort((a, b) => Number(b.primary) - Number(a.primary)).map((r) => r.github_repo);
  // 知らないリポジトリを指す URL は、そのまま API に送って理由を出す
  const repository = search.get("repo") ?? names[0];
  const documentRef = search.get("ref");
  return (
    <>
      <TopBar title={t("routes.documents.title")} />
      {rows === null || repository === undefined ? (unread(read) ?? <EmptyState kind="notFound" nextTo={routePath("R2")} />) : (
        <RepositoryDocuments key={`${repository} ${documentRef}`} client={client} io={io} projectId={projectId} repository={repository} repositories={names} documentRef={documentRef} />
      )}
    </>
  );
}

export function DocumentsScreen({ client, io, params, frame }: ScreenProps) {
  const projectId = params["projectId"] ?? "";
  const [search] = useSearchParams();
  const id = search.get("doc");
  return id !== null || search.get("repo") === SHARED_DOCUMENTS ? (
    <SharedDocuments client={client} io={io} projectId={projectId} teamId={frame.projectTeams?.get(projectId) ?? null} id={id} />
  ) : (
    <RepositoriesOfProject client={client} io={io} projectId={projectId} />
  );
}
