import type { ResultOf } from "@nd-factory/contracts/operation";
import { SHARED_DOCUMENTS } from "@nd-factory/contracts/operations";
import { type ReactNode, useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { Link, Navigate, useNavigate } from "react-router";
import type { ListRow, OpNamed, RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { documentsPath, routePath } from "../../routes/route-table.ts";
import { EmptyState } from "../../ui/empty-state.tsx";
import { CopyButton } from "../../ui/copy-button.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { usePlace } from "../shared/place.tsx";
import { type ReadSpec, rowsOf, type ScreenReadView, useScreenRead, valueOf } from "../shared/read.ts";
import { DocumentIndex, type DocumentRow, type DocumentSet, documentsOf, RepositoryList, RepositoryPicker } from "./document-list.tsx";
import { tagOf } from "./document-ref.tsx";
import { DocumentTabContext, documentUrlOf, urlTextOf, useDocumentLocation } from "./document-url.ts";
import { type DocumentTo, DocumentView, unread, ViewSwitch } from "./document-view.tsx";
import { useMedia } from "./media.ts";
import { PANED_MEDIA } from "../../ui/panels.ts";
import { githubFileUrl } from "./links.ts";
import { SharedDocuments, SharedSection } from "./shared-documents.tsx";
import { DocumentSideContext } from "./side-slot.ts";

// R22 プロジェクトの文書（docs/nd-factory/detail/documents.md）。640 px 未満では、文書の一覧を枠の左の列に、本文をページに描く。
// 640 px 以上では、一覧をサイドバー（side-documents.tsx）に、文書を 1 つずつのタブ（DocumentsScreen）に描き、文書の決まっていない URL だけをページに描く（DocumentsPage）

type Repository = ListRow<"repositories.list">;
type Body = Extract<ResultOf<OpNamed<"documents.get">>, { ok: true }>["item"];
type ScreenProps = RouteScreenProps<"R22">;
export type Reading = Pick<ScreenProps, "client" | "io"> & { projectId: string };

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
export type RepositoryChoice = { repo: string | null; ref: string | null };

export function choiceOf(list: string): RepositoryChoice {
  const params = new URLSearchParams(list.split("?")[1]);
  return { repo: params.get("repo"), ref: params.get("ref") };
}

// 読めたリポジトリの一覧と、選んだリポジトリの選んだ版の文書。リポジトリを読めなければ、その理由の表示
type UnreadSource = { kind: "unread"; reason: ReactNode; notFound: boolean };
type RepositoryNames = { kind: "names"; repositories: readonly string[]; repository: string };
export type Found = { kind: "repository"; repositories: readonly string[]; repository: string; documentRef: string | null; read: ScreenReadView<DocumentSet | null>; set: DocumentSet | null; documentTo: DocumentTo };
type RepositorySource = UnreadSource | Found;

/** 選んだリポジトリの選んだ版の文書を読む。リポジトリか版を替えたら、key で作り直す */
export function ReadDocuments({ client, io, projectId, repository, repositories, documentRef, children }: Reading & Pick<Found, "repository" | "repositories" | "documentRef"> & { children: (source: Found) => ReactNode }) {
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

/** プロジェクトのリポジトリを読み、出すリポジトリを決める。asked は URL か一覧で選んだリポジトリで、null は主のリポジトリ */
export function ReadRepositories({ client, io, projectId, asked, children }: Reading & { asked: string | null; children: (source: UnreadSource | RepositoryNames) => ReactNode }) {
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
  const repository = asked ?? names[0];
  if (read.kind === "loading") return <Loading />;
  if (rows === null || repository === undefined) {
    return children({ kind: "unread", reason: unread(read) ?? <EmptyState kind="notFound" nextTo={routePath("R2")} />, notFound: read.kind === "notFound" });
  }
  return children({ kind: "names", repositories: names, repository });
}

function ReadRepository({ choice, children, ...reading }: Reading & { choice: RepositoryChoice; children: (source: RepositorySource) => ReactNode }) {
  return (
    <ReadRepositories {...reading} asked={choice.repo}>
      {(source) =>
        source.kind === "unread" ? (
          children(source)
        ) : (
          <ReadDocuments key={`${source.repository} ${choice.ref}`} {...reading} repository={source.repository} repositories={source.repositories} documentRef={choice.ref}>
            {children}
          </ReadDocuments>
        )
      }
    </ReadRepositories>
  );
}

// 開く文書。指していなければ、Pull Request の版ではその Pull Request が変えた文書を、ほかでは最初の文書を開く
const documentToOpen = (set: DocumentSet, asked: string | null): DocumentRow | undefined => {
  const documents = documentsOf(set);
  return asked === null ? (documents.find((d) => d.changed) ?? documents[0]) : documents.find((d) => d.path === asked);
};

/** 選んだ版の文書を読めていないときの表示。読めていれば null。defaultLink は、設定のブランチで開くリンク */
export function UnreadDocuments({ source: { read, set, documentRef }, defaultLink }: { source: Found; defaultLink: ReactNode }) {
  if (set !== null) return null;
  return (
    <>
      {unread(read) ?? <Loading />}
      {read.kind === "error" && documentRef !== null ? defaultLink : null}
    </>
  );
}

function OpenDefault({ projectId, repository, path }: { projectId: string; repository: string; path: string | null }) {
  const { t } = useI18n();
  return <Link to={documentsPath(projectId, { repo: repository, ...(path === null ? {} : { path }) })}>{t("screens.documents.ref.openDefault")}</Link>;
}

// 枠の左の列（640 px 未満）の「リポジトリの文書」の節の中身。asked は URL が指す文書のパス、current は開いている文書のパス
function RepositorySection({ client, io, projectId, source, asked, current }: Reading & { source: Found; asked: string | null; current: string | null }) {
  const navigate = useNavigate();
  const { repositories, repository, documentRef, set, documentTo } = source;
  return (
    <>
      <RepositoryPicker
        repositories={repositories}
        repository={repository}
        onRepository={(next) => void navigate(documentsPath(projectId, { repo: next }))}
        documentRef={documentRef}
        // 同じ文書を、選んだ版で読み続ける
        onRef={(ref) => void navigate(documentsPath(projectId, { repo: repository, ...(ref === null ? {} : { ref }), ...(asked === null ? {} : { path: asked }) }))}
      />
      <RepositoryList client={client} io={io} set={set} current={current} documentTo={documentTo} />
    </>
  );
}

// 共有文書を開いている間の、枠の左の列の「リポジトリの文書」の節。一覧を自分で読む
function OwnRepositorySection({ choice, ...reading }: Reading & { choice: RepositoryChoice }) {
  return (
    <ReadRepository {...reading} choice={choice}>
      {(source) =>
        source.kind === "unread" ? (
          source.reason
        ) : (
          <>
            <UnreadDocuments source={source} defaultLink={<OpenDefault projectId={reading.projectId} repository={source.repository} path={null} />} />
            <NoDocuments set={source.set} />
            <RepositorySection {...reading} source={source} asked={null} current={null} />
          </>
        )
      }
    </ReadRepository>
  );
}

/** 選んだ版に文書が 1 つも無いことの表示。読めていないか、あれば null */
export function NoDocuments({ set }: { set: DocumentSet | null }) {
  const { t } = useI18n();
  return set === null || documentsOf(set).length > 0 ? null : <p data-state="empty">{t("screens.documents.empty")}</p>;
}

// 描かれたら、見つからないことを知らせる
function Gone({ tell }: { tell: () => void }) {
  useEffect(tell, []);
  return null;
}

type BodyProps = Reading & { source: RepositorySource; asked: string | null; sharedSection: ReactNode };

// リポジトリの文書の本文。枠の左の列があれば（640 px 未満）、一覧も出す
function RepositoryBody({ client, io, projectId, source, asked, sharedSection }: BodyProps) {
  const { t } = useI18n();
  const side = useContext(DocumentSideContext);
  const tab = useContext(DocumentTabContext);
  const index = (section: ReactNode) => (side === null ? null : createPortal(<DocumentIndex shared={sharedSection} repository={section} />, side));
  if (source.kind === "unread") return <>{index(null)}{source.reason}{source.notFound && tab !== null ? <Gone tell={tab.gone} /> : null}</>;
  const { set, documentRef, documentTo } = source;
  const current = set === null ? undefined : documentToOpen(set, asked);
  return (
    <>
      {index(<RepositorySection client={client} io={io} projectId={projectId} source={source} asked={asked} current={current?.path ?? null} />)}
      {set === null ? (
        <UnreadDocuments
          source={source}
          // 文書のタブでは、同じ文書を設定のブランチで開き直す
          defaultLink={<OpenDefault projectId={projectId} repository={source.repository} path={tab === null ? null : asked} />}
        />
      ) : current !== undefined ? (
        <DocumentPane client={client} io={io} projectId={projectId} set={set} documentRef={documentRef} current={current} chosen={asked !== null} documentTo={documentTo} />
      ) : asked !== null ? (
        <>
          <ErrorNotice code="document_not_found" />
          <Link to={documentTo((tab === null ? undefined : documentToOpen(set, null)?.path) ?? "")}>{t("screens.documents.openFirst")}</Link>
          {tab === null ? null : <Gone tell={tab.gone} />}
        </>
      ) : (
        <NoDocuments set={set} />
      )}
    </>
  );
}

const readOf = ({ search }: { search: string }) => {
  const params = new URLSearchParams(search);
  return { id: params.get("doc"), shared: params.has("doc") || params.get("repo") === SHARED_DOCUMENTS, path: params.get("path") };
};

/** 1 つの文書。640 px 未満の R22 と、文書のパネルの文書のタブが使う */
export function DocumentsScreen({ client, io, frame, self, params }: ScreenProps) {
  const { t } = useI18n();
  const projectId = params["projectId"] ?? "";
  const location = useDocumentLocation();
  const { id, shared, path } = readOf(location);
  // 共有文書を開いている間も、一覧のリポジトリの節は、最後に選んだリポジトリと版のままにする
  const list = useRef("");
  list.current = documentUrlOf(urlTextOf(location))?.list ?? list.current;
  const choice = choiceOf(list.current);
  const reading = { client, io, projectId };
  if (shared) return <SharedDocuments {...reading} self={self} deviceOpening={frame.deviceOpening === true} id={id} repositorySection={<OwnRepositorySection {...reading} choice={choice} />} />;
  return (
    <>
      <TopBar title={t("routes.documents.title")} />
      <ReadRepository {...reading} choice={choice}>
        {(source) => <RepositoryBody {...reading} source={source} asked={path} sharedSection={<SharedSection {...reading} current={null} />} />}
      </ReadRepository>
    </>
  );
}

/** R22 のページ。640 px 未満では一覧と文書を、640 px 以上では、文書の決まっていない URL だけを描く */
export function DocumentsPage(props: ScreenProps) {
  return useMedia(PANED_MEDIA) ? <UnsettledDocument {...props} /> : <DocumentsScreen {...props} />;
}

// 文書の決まっていない URL。読めば決まる URL（リポジトリを省いた path・Pull Request の版だけ）は、読めた後にその文書の URL へ置き換え、
// ほかはサイドバーの一覧から選ぶ案内を出す
function UnsettledDocument({ client, io, frame, params }: ScreenProps) {
  const { t } = useI18n();
  const projectId = params["projectId"] ?? "";
  const { search, pathname, hash } = usePlace() as { search: string; pathname: string; hash?: string };
  const { path } = readOf({ search });
  const url = documentUrlOf(`${pathname}${search}`);
  const choice = choiceOf(url?.list ?? "");
  const reading = { client, io, projectId };
  const hidden = frame.projectTeams !== null && !frame.projectTeams.has(projectId);
  let body: ReactNode;
  if (hidden) body = <EmptyState kind="notFound" nextTo={routePath("R2")} />;
  else if (url?.settles !== true) {
    body = (
      <p className="nd-note" data-guide="choose">
        {t("screens.documents.choose")}
      </p>
    );
  } else if (path !== null) {
    body = (
      <ReadRepositories {...reading} asked={null}>
        {(source) => {
          if (source.kind === "unread") return source.reason;
          const query = new URLSearchParams(search);
          query.set("repo", source.repository);
          return <Navigate to={`${pathname}?${query}${hash ?? ""}`} replace />;
        }}
      </ReadRepositories>
    );
  } else {
    body = (
      <ReadRepository {...reading} choice={choice}>
        {(source) => {
          if (source.kind === "unread") return source.reason;
          const first = source.set === null ? undefined : documentToOpen(source.set, null);
          if (first !== undefined) return <Navigate to={source.documentTo(first.path)} replace />;
          return (
            <>
              <UnreadDocuments source={source} defaultLink={null} />
              <NoDocuments set={source.set} />
            </>
          );
        }}
      </ReadRepository>
    );
  }
  return (
    <>
      <TopBar title={t("routes.documents.title")} />
      {body}
    </>
  );
}
