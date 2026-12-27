import { type ReactNode, useEffect } from "react";
import { Navigate, useNavigate } from "react-router";
import type { RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { documentsPath, routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { DOCUMENTS_PAGE_STATE } from "../../ui/panels.ts";
import { SelectField } from "../../ui/select-field.tsx";
import { type DocumentChoice, listOf } from "../frame/document-choice.ts";
import { DocumentSections, RepositoryList, RepositoryPicker } from "./document-list.tsx";
import type { DocumentUrl, OpenDocumentUrl } from "./document-url.ts";
import { choiceOf, NoDocuments, ReadDocuments, type Reading, ReadRepositories, type RepositoryChoice, UnreadDocuments } from "./documents.tsx";
import { SharedSection } from "./shared-documents.tsx";

// サイドバーの文書の一覧（docs/nd-factory/panel-layout-documents.md の「一覧の中身」）。640 px 以上で、サイドバーに出している間だけ描いて読む。
// 行を押すと文書のタブで開き、プロジェクト・リポジトリ・版を替えても URL は変えない。640 px 未満では、同じ一覧を 1 つのページに描く（DocumentListPage）

/** 欄の「今見ている会話に合わせる」の値。プロジェクトの ID と重ならない */
const FOLLOW = "";

export type SideDocumentsProps = Pick<RouteScreenProps<"R22">, "client" | "io"> & {
  // 見られるプロジェクト。まだ読めていなければ null
  projects: readonly { readonly project_id: string; readonly name: string }[] | null;
  // プロジェクトの一覧を読めなかったとき、読み直す操作。読めたか、読んでいる途中なら null
  retry: (() => void) | null;
  // 今見ている会話のプロジェクト。会話が無いか、プロジェクトの分からない会話では null、まだ分からなければ undefined
  followed: string | null | undefined;
  choice: DocumentChoice;
  // 最後に見た文書。その行に印を付ける
  seen: OpenDocumentUrl | null;
  // 印の付いた文書を、選んだ版の URL に替える
  onVersion: (to: string) => void;
};

/** 文書の一覧。onProject を渡すと、プロジェクトが決まったときに、一覧の代わりにその答えを描く */
export function SideDocuments({ client, io, projects, retry, followed, choice, seen, onVersion, onProject }: SideDocumentsProps & { onProject?: (projectId: string) => ReactNode }) {
  const { t } = useI18n();
  const isHidden = (id: string) => projects !== null && !projects.some(({ project_id }) => project_id === id);
  // 選んだプロジェクトが見られなくなったら、黙って会話に合わせる
  const lost = choice.projectId !== null && isHidden(choice.projectId);
  useEffect(() => {
    if (lost) choice.pickProject(null);
  }, [lost]);
  const picked = lost ? null : choice.projectId;
  const talked = followed != null && isHidden(followed) ? null : followed;
  const projectId = picked ?? talked;
  const talkedName = projects?.find(({ project_id }) => project_id === talked)?.name;
  const follow = { value: FOLLOW, label: talkedName === undefined ? t("screens.documents.project.followNone") : t("screens.documents.project.follow", { project: talkedName }) };
  // 選ぶ欄が無い間は、選ぶ文を出さない
  let unchosen = <p data-guide="project">{t("screens.documents.project.choose")}</p>;
  if (projects === null && retry !== null) unchosen = <ErrorNotice code="unavailable" onRetry={retry} />;
  else if (projects === null || projectId === undefined) unchosen = <Loading />;
  return (
    <nav className="nd-docs-list" aria-label={t("screens.documents.list.title")}>
      {projects === null ? null : (
        <SelectField
          label={t("screens.documents.project.label")}
          value={picked ?? FOLLOW}
          options={[follow, ...projects.map(({ project_id, name }) => ({ value: project_id, label: name }))]}
          onChange={(value) => choice.pickProject(value === FOLLOW ? null : value)}
        />
      )}
      {projectId == null || (onProject !== undefined && projects === null) ? unchosen : onProject !== undefined ? onProject(projectId) : <ProjectDocuments key={projectId} client={client} io={io} projectId={projectId} choice={choice} seen={seen} onVersion={onVersion} />}
    </nav>
  );
}

export type ListPageProps = Omit<SideDocumentsProps, "seen" | "onVersion"> & {
  // 開いている一覧の URL。プロジェクトの決まっていない入口（リポジトリの上の「文書」）では null
  url: DocumentUrl | null;
};

/**
 * 640 px 未満の文書の一覧のページ（docs/nd-factory/panel-layout-documents.md の「狭い幅の文書」）。
 * 入口ではプロジェクトが決まるまで URL を変えず、決まったらその一覧の URL へ置き換える。その後は、欄で選んだものを URL に置き換える
 */
export function DocumentListPage({ url, choice, ...rest }: ListPageProps) {
  const navigate = useNavigate();
  const { projects, followed } = rest;
  const list = url?.list ?? null;
  // 共有文書から戻ったときも、リポジトリの節は最後に選んだリポジトリと版のままにする
  useEffect(() => {
    if (list !== null) choice.pickList(list);
  }, [list]);
  const props = { ...rest, seen: null, onVersion: () => {} };
  if (url === null) {
    return <SideDocuments {...props} choice={choice} onProject={(projectId) => <Navigate to={listOf(choice, projectId) || documentsPath(projectId, {})} replace />} />;
  }
  const { projectId } = url;
  if (projects?.every(({ project_id }) => project_id !== projectId) === true) return <EmptyState kind="notFound" nextTo={routePath("R2")} />;
  const shown: DocumentChoice = {
    ...choice,
    projectId: choice.projectId === null && followed === projectId ? null : projectId,
    list: list ?? choice.list,
    pickProject(next) {
      choice.pickProject(next);
      // 会話に合わせるプロジェクトは、入口と同じ所で決める
      if (next === null) void navigate(routePath("R2"), { replace: true, state: DOCUMENTS_PAGE_STATE });
      else void navigate(documentsPath(next, {}), { replace: true });
    },
    pickList: (next) => void navigate(next, { replace: true }),
  };
  return <SideDocuments {...props} choice={shown} />;
}

function ProjectDocuments({ choice, seen, onVersion, ...reading }: Reading & Pick<SideDocumentsProps, "choice" | "seen" | "onVersion">) {
  const { projectId } = reading;
  const marked = new URLSearchParams(seen?.projectId === projectId ? seen.to.split(/[?#]/)[1] : "");
  const repositoryChoice = choiceOf(listOf(choice, projectId));
  return (
    <DocumentSections
      shared={<SharedSection {...reading} current={marked.get("doc")} />}
      repository={<SideRepository {...reading} chosen={repositoryChoice} marked={{ repo: marked.get("repo"), path: marked.get("path") }} pickList={choice.pickList} onVersion={onVersion} />}
    />
  );
}

type SideRepositoryProps = Reading & Pick<SideDocumentsProps, "onVersion"> & Pick<DocumentChoice, "pickList"> & { chosen: RepositoryChoice; marked: { repo: string | null; path: string | null } };

// 「リポジトリの文書」の節。版かリポジトリを替えても、選ぶ欄は作り直さず、フォーカスを残す
function SideRepository({ chosen, marked, pickList, onVersion, ...reading }: SideRepositoryProps) {
  const { t } = useI18n();
  const { client, io, projectId } = reading;
  return (
    <ReadRepositories {...reading} asked={chosen.repo}>
      {(names) => {
        if (names.kind === "unread") return names.reason;
        const { repository, repositories } = names;
        const current = marked.repo === repository ? marked.path : null;
        const pickRef = (ref: string | null) => {
          const version = { repo: repository, ...(ref === null ? {} : { ref }) };
          pickList(documentsPath(projectId, version));
          if (current !== null) onVersion(documentsPath(projectId, { ...version, path: current }));
        };
        return (
          <>
            <RepositoryPicker repositories={repositories} repository={repository} onRepository={(repo) => pickList(documentsPath(projectId, { repo }))} documentRef={chosen.ref} onRef={pickRef} />
            <ReadDocuments key={`${repository} ${chosen.ref}`} {...reading} repository={repository} repositories={repositories} documentRef={chosen.ref}>
              {(source) => (
                <>
                  <UnreadDocuments source={source} defaultLink={<Button onClick={() => pickRef(null)}>{t("screens.documents.ref.openDefault")}</Button>} />
                  <NoDocuments set={source.set} />
                  <RepositoryList client={client} io={io} set={source.set} current={current} documentTo={source.documentTo} />
                </>
              )}
            </ReadDocuments>
          </>
        );
      }}
    </ReadRepositories>
  );
}
