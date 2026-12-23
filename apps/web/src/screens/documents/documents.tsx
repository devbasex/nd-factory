import type { ResultOf } from "@nd-factory/contracts/operation";
import { SHARED_DOCUMENTS } from "@nd-factory/contracts/operations";
import { type ReactNode, useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { Link, Navigate, useLocation, useNavigate } from "react-router";
import type { ListRow, OpNamed, RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { documentsPath, routePath } from "../../routes/route-table.ts";
import { EmptyState } from "../../ui/empty-state.tsx";
import { CopyButton } from "../../ui/copy-button.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { type ReadSpec, rowsOf, type ScreenReadView, useScreenRead, valueOf } from "../shared/read.ts";
import { DocumentIndex, type DocumentRow, type DocumentSet, documentsOf, RepositoryList } from "./document-list.tsx";
import { tagOf } from "./document-ref.tsx";
import { DocumentTabContext, documentUrlOf, urlTextOf, useDocumentLocation } from "./document-url.ts";
import { type DocumentTo, DocumentView, unread, ViewSwitch } from "./document-view.tsx";
import { githubFileUrl } from "./links.ts";
import { SharedDocuments, SharedSection } from "./shared-documents.tsx";
import { DocumentSideContext } from "./side-slot.ts";

// R22 プロジェクトの文書（docs/nd-factory/detail/documents.md）。1024 px 未満では、文書の一覧を枠の左の列に、本文をページに描く。
// 1024 px 以上では文書のパネルに描き、一覧は先頭のタブ（DocumentListScreen）、文書は 1 つずつのタブ（DocumentsScreen）になる

type Repository = ListRow<"repositories.list">;
type Body = Extract<ResultOf<OpNamed<"documents.get">>, { ok: true }>["item"];
type ScreenProps = RouteScreenProps<"R22">;
type Reading = Pick<ScreenProps, "client" | "io"> & { projectId: string };

type PaneProps = Reading & { set: DocumentSet; documentRef: string | null; current: DocumentRow; chosen: boolean; documentTo: DocumentTo };

function DocumentPane({ client, io, projectId, set, documentRef, current, chosen, documentTo }: PaneProps) {
  const { t } = useI18n();
  const location = useDocumentLocation();
  const tab = useContext(DocumentTabContext);
  const navigate = useNavigate();
  useEffect(() => tab?.named(current.title), [current.title]);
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

// 一覧と本文に出すリポジトリと版。repo を省くと、主のリポジトリ
type RepositoryChoice = { repo: string | null; ref: string | null };

function choiceOf(list: string): RepositoryChoice {
  const params = new URLSearchParams(list.split("?")[1]);
  return { repo: params.get("repo"), ref: params.get("ref") };
}

// 読めたリポジトリの一覧と、選んだリポジトリの選んだ版の文書。リポジトリを読めなければ、その理由の表示
type RepositorySource =
  | { kind: "unread"; reason: ReactNode; notFound: boolean }
  | { kind: "repository"; repositories: readonly string[]; repository: string; documentRef: string | null; read: ScreenReadView<DocumentSet | null>; set: DocumentSet | null; documentTo: DocumentTo };
type Found = Extract<RepositorySource, { kind: "repository" }>;
type SourceProps = Reading & { choice: RepositoryChoice; children: (source: RepositorySource) => ReactNode };

function ReadDocuments({ client, io, projectId, repository, repositories, documentRef, children }: Reading & Pick<Found, "repository" | "repositories" | "documentRef"> & Pick<SourceProps, "children">) {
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
  return children({ kind: "repository", repositories, repository, documentRef, read, set: valueOf(read), documentTo });
}

function ReadRepository({ client, io, projectId, choice, children }: SourceProps) {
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
  const repository = choice.repo ?? names[0];
  if (read.kind === "loading") return <Loading />;
  if (rows === null || repository === undefined) {
    return children({ kind: "unread", reason: unread(read) ?? <EmptyState kind="notFound" nextTo={routePath("R2")} />, notFound: read.kind === "notFound" });
  }
  return (
    <ReadDocuments key={`${repository} ${choice.ref}`} client={client} io={io} projectId={projectId} repository={repository} repositories={names} documentRef={choice.ref}>
      {children}
    </ReadDocuments>
  );
}

// 開く文書。指していなければ、Pull Request の版ではその Pull Request が変えた文書を、ほかでは最初の文書を開く
const documentToOpen = (set: DocumentSet, asked: string | null): DocumentRow | undefined => {
  const documents = documentsOf(set);
  return asked === null ? (documents.find((d) => d.changed) ?? documents[0]) : documents.find((d) => d.path === asked);
};

// 選んだ版の文書を読めていないときの表示。読めていれば null
function UnreadDocuments({ projectId, source: { read, set, repository, documentRef } }: { projectId: string; source: Found }) {
  const { t } = useI18n();
  if (set !== null) return null;
  return (
    <>
      {unread(read) ?? <Loading />}
      {read.kind === "error" && documentRef !== null ? <Link to={documentsPath(projectId, { repo: repository })}>{t("screens.documents.ref.openDefault")}</Link> : null}
    </>
  );
}

// 一覧の「リポジトリの文書」の節の中身。asked は URL が指す文書のパス、current は開いている文書のパス
function RepositorySection({ client, io, projectId, source, asked, current }: Reading & { source: Found; asked: string | null; current: string | null }) {
  const navigate = useNavigate();
  const { repositories, repository, documentRef, set, documentTo } = source;
  // 選んだ後も一覧を見せる。文書のパネルでは、一覧のタブに留まる
  const showList = (to: string) => void navigate(to, { state: { showList: true } });
  return (
    <RepositoryList
      client={client}
      io={io}
      repositories={repositories}
      repository={repository}
      onRepository={(next) => showList(documentsPath(projectId, { repo: next }))}
      documentRef={documentRef}
      // 同じ文書を、選んだ版で読み続ける
      onRef={(ref) => showList(documentsPath(projectId, { repo: repository, ...(ref === null ? {} : { ref }), ...(asked === null ? {} : { path: asked }) }))}
      set={set}
      current={current}
      documentTo={documentTo}
    />
  );
}

// 一覧の「リポジトリの文書」の節。リポジトリの文書の本文を開いていない所で、一覧を自分で読む。opening は、開く文書を指す URL なら、読めた後にその文書へ移るか
function OwnRepositorySection({ choice, asked, opening = false, onGone, ...reading }: Reading & { choice: RepositoryChoice; asked: string | null; opening?: boolean; onGone?: () => void }) {
  const { t } = useI18n();
  return (
    <ReadRepository {...reading} choice={choice}>
      {(source) => {
        if (source.kind === "unread") return <>{source.reason}{source.notFound && onGone !== undefined ? <Gone tell={onGone} /> : null}</>;
        const { set, documentTo } = source;
        const first = set === null ? undefined : documentToOpen(set, asked);
        return (
          <>
            <UnreadDocuments projectId={reading.projectId} source={source} />
            {set !== null && documentsOf(set).length === 0 ? <p data-state="empty">{t("screens.documents.empty")}</p> : null}
            {opening && first !== undefined ? <Navigate to={documentTo(first.path)} replace /> : null}
            <RepositorySection {...reading} source={source} asked={asked} current={asked} />
          </>
        );
      }}
    </ReadRepository>
  );
}

// 描かれたら、見つからないことを知らせる
function Gone({ tell }: { tell: () => void }) {
  useEffect(tell, []);
  return null;
}

type BodyProps = Reading & { source: RepositorySource; asked: string | null; sharedSection: ReactNode };

// リポジトリの文書の本文。枠の左の列があれば（1024 px 未満）、一覧も出す
function RepositoryBody({ client, io, projectId, source, asked, sharedSection }: BodyProps) {
  const { t } = useI18n();
  const side = useContext(DocumentSideContext);
  const tab = useContext(DocumentTabContext);
  const index = (section: ReactNode) => (side === null ? null : createPortal(<DocumentIndex back shared={sharedSection} repository={section} />, side));
  if (source.kind === "unread") return <>{index(null)}{source.reason}{source.notFound && tab !== null ? <Gone tell={tab.gone} /> : null}</>;
  const { set, documentRef, documentTo } = source;
  const current = set === null ? undefined : documentToOpen(set, asked);
  return (
    <>
      {index(<RepositorySection client={client} io={io} projectId={projectId} source={source} asked={asked} current={current?.path ?? null} />)}
      {set === null ? (
        <UnreadDocuments projectId={projectId} source={source} />
      ) : current !== undefined ? (
        <DocumentPane client={client} io={io} projectId={projectId} set={set} documentRef={documentRef} current={current} chosen={asked !== null} documentTo={documentTo} />
      ) : asked !== null ? (
        <>
          <ErrorNotice code="document_not_found" />
          <Link to={documentTo("")}>{t("screens.documents.openFirst")}</Link>
          {tab === null ? null : <Gone tell={tab.gone} />}
        </>
      ) : (
        <p data-state="empty">{t("screens.documents.empty")}</p>
      )}
    </>
  );
}

const readOf = ({ search }: { search: string }) => {
  const params = new URLSearchParams(search);
  return { id: params.get("doc"), shared: params.has("doc") || params.get("repo") === SHARED_DOCUMENTS, path: params.get("path") };
};

/** 1 つの文書。1024 px 未満の R22 と、文書のパネルの文書のタブが使う */
export function DocumentsScreen({ client, io, params, frame }: ScreenProps) {
  const { t } = useI18n();
  const projectId = params["projectId"] ?? "";
  const location = useDocumentLocation();
  const { id, shared, path } = readOf(location);
  const teamId = frame.projectTeams?.get(projectId) ?? null;
  // 共有文書を開いている間も、一覧のリポジトリの節は、最後に選んだリポジトリと版のままにする
  const list = useRef("");
  list.current = documentUrlOf(urlTextOf(location))?.list ?? list.current;
  const choice = choiceOf(list.current);
  const reading = { client, io, projectId };
  if (shared) return <SharedDocuments {...reading} teamId={teamId} id={id} repositorySection={<OwnRepositorySection {...reading} choice={choice} asked={null} />} />;
  return (
    <>
      <TopBar title={t("routes.documents.title")} />
      <ReadRepository {...reading} choice={choice}>
        {(source) => <RepositoryBody {...reading} source={source} asked={path} sharedSection={<SharedSection {...reading} teamId={teamId} current={null} />} />}
      </ReadRepository>
    </>
  );
}

/**
 * 文書のパネルの先頭のタブに出す一覧。list は、リポジトリの節に出すリポジトリと版の URL。
 * 文書を決めていない URL（リポジトリか文書を省いた URL）で開いたら、読めた後に開く文書へ移る
 */
export function DocumentListScreen({ client, io, params, frame, list, onGone }: ScreenProps & { list: string; onGone: () => void }) {
  const { t } = useI18n();
  const projectId = params["projectId"] ?? "";
  const location = useLocation();
  const url = documentUrlOf(urlTextOf(location));
  const here = url?.projectId === projectId;
  const { id, shared, path } = here ? readOf(location) : { id: null, shared: false, path: null };
  const chosen = (location.state as { showList?: boolean } | null)?.showList === true;
  const reading = { client, io, projectId };
  return (
    <>
      <TopBar title={t("routes.documents.title")} />
      <DocumentIndex
        shared={<SharedSection {...reading} teamId={frame.projectTeams?.get(projectId) ?? null} current={id} />}
        repository={<OwnRepositorySection {...reading} choice={choiceOf(list)} asked={path} opening={here && url.id === null && !shared && !chosen} onGone={onGone} />}
      />
    </>
  );
}
