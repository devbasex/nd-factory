import { Link, useNavigate } from "react-router";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { SHARED_DOCUMENTS } from "@nd-factory/contracts/operations";
import { documentsPath, routePath } from "../../routes/route-table.ts";
import { SelectField } from "../../ui/select-field.tsx";
import { DocumentRef } from "./document-ref.tsx";
import { DocumentSearch, type SearchProps } from "./document-search.tsx";

export type DocumentSet = ListRow<"documents.list">;
type Entry = DocumentSet["documents"][number];
export type DocumentRow = Extract<Entry, { kind: "document" }>;

export const documentsOf = (set: DocumentSet): DocumentRow[] => set.documents.filter((entry) => entry.kind === "document");

type Props = Pick<SearchProps, "client" | "io"> & {
  projectId: string;
  repositories: readonly string[];
  repository: string;
  onRepository: (repository: string) => void;
  // 選んだ版。null は設定で決めたブランチの先頭
  documentRef: string | null;
  onRef: (ref: string | null) => void;
  // 読み込み中と、読めないときは null
  set: DocumentSet | null;
  current: string | null;
  documentTo: (path: string) => string;
};

function Rows({ entries, current, documentTo }: { entries: readonly Entry[] } & Pick<Props, "current" | "documentTo">) {
  const { t } = useI18n();
  return (
    <ul>
      {entries.map((entry, index) => (
        <li key={index} data-depth={entry.depth}>
          {entry.kind === "document" ? (
            <Link to={documentTo(entry.path)} aria-current={entry.path === current ? "page" : undefined}>
              {entry.title}
              {entry.changed ? <span className="nd-docs-changed">{t("screens.documents.list.changed")}</span> : null}
            </Link>
          ) : entry.kind === "group" ? (
            <strong>{entry.title}</strong>
          ) : (
            <span className="nd-note" data-missing={entry.path}>
              {t("screens.documents.list.missing", { title: entry.title })}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** 左の列の上に置く、セッションへ戻る道と、共有文書とリポジトリの文書の切り替え */
export function ListHead({ projectId, shared }: { projectId: string; shared: boolean }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  return (
    <>
      <Link className="nd-link-block" to={routePath("R2")} state={{ showList: true }}>
        {t("screens.documents.list.back")}
      </Link>
      <div className="nd-modes" role="group" aria-label={t("screens.documents.sources.label")}>
        {[true, false].map((value) => (
          <button key={String(value)} type="button" aria-pressed={value === shared} onClick={() => void navigate(documentsPath(projectId, value ? { repo: SHARED_DOCUMENTS } : {}))}>
            {t(value ? "screens.documents.sources.shared" : "screens.documents.sources.repository")}
          </button>
        ))}
      </div>
    </>
  );
}

// 枠の左の列に出す、文書の一覧
export function DocumentList({ client, io, projectId, repositories, repository, onRepository, documentRef, onRef, set, current, documentTo }: Props) {
  const { t } = useI18n();
  const listed = set?.documents.filter((entry) => entry.kind !== "document" || entry.listed) ?? [];
  const rest = set === null ? [] : documentsOf(set).filter((entry) => !entry.listed);
  const notes = set === null ? [] : [
    ...set.outline_errors.map((path) => t("screens.documents.list.outlineError", { path })),
    ...(set.pull_request?.changes_truncated === true ? [t("screens.documents.list.changesTruncated")] : []),
    ...(set.truncated ? [t("screens.documents.list.truncated")] : []),
    ...(set.untitled > 0 ? [t("screens.documents.list.untitled", { count: set.untitled })] : []),
  ];
  return (
    <nav className="nd-docs-list" aria-label={t("screens.documents.list.title")}>
      <ListHead projectId={projectId} shared={false} />
      {repositories.length < 2 ? null : (
        <SelectField label={t("screens.documents.list.repository")} value={repository} options={repositories.map((name) => ({ value: name, label: name }))} onChange={onRepository} />
      )}
      <DocumentRef current={documentRef} onChoose={onRef} />
      {set === null ? null : <DocumentSearch key={set.commit} client={client} io={io} set={set} source={set.repository} documentTo={documentTo} />}
      {notes.map((note) => (
        <p key={note} className="nd-note" role="note">
          {note}
        </p>
      ))}
      <Rows entries={listed} current={current} documentTo={documentTo} />
      {rest.length === 0 ? null : (
        <>
          <h2>{t("screens.documents.list.unlisted")}</h2>
          <Rows entries={rest} current={current} documentTo={documentTo} />
        </>
      )}
    </nav>
  );
}
