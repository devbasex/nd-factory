import { useEffect } from "react";
import type { RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { documentsPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { type DocumentChoice, listOf } from "../frame/document-choice.ts";
import { DocumentSections, RepositoryList, RepositoryPicker } from "./document-list.tsx";
import type { OpenDocumentUrl } from "./document-url.ts";
import { choiceOf, NoDocuments, ReadDocuments, type Reading, ReadRepositories, type RepositoryChoice, UnreadDocuments } from "./documents.tsx";
import { SharedSection } from "./shared-documents.tsx";

// サイドバーの文書の一覧（docs/nd-factory/panel-layout-documents.md の「一覧の中身」）。640 px 以上で、サイドバーに出している間だけ描いて読む。
// 行を押すと文書のタブで開き、プロジェクト・リポジトリ・版を替えても URL は変えない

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

export function SideDocuments({ client, io, projects, retry, followed, choice, seen, onVersion }: SideDocumentsProps) {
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
      {projectId == null ? unchosen : <ProjectDocuments key={projectId} client={client} io={io} projectId={projectId} choice={choice} seen={seen} onVersion={onVersion} />}
    </nav>
  );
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
