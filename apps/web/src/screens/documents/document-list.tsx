import type { ReactNode } from "react";
import { Link } from "react-router";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { SelectField } from "../../ui/select-field.tsx";
import { DocumentRef } from "./document-ref.tsx";
import { DocumentRowLink } from "./document-row-link.tsx";
import { DocumentSearch, type SearchProps } from "./document-search.tsx";

export type DocumentSet = ListRow<"documents.list">;
type Entry = DocumentSet["documents"][number];
export type DocumentRow = Extract<Entry, { kind: "document" }>;

export const documentsOf = (set: DocumentSet): DocumentRow[] => set.documents.filter((entry) => entry.kind === "document");

type PickerProps = {
  repositories: readonly string[];
  repository: string;
  onRepository: (repository: string) => void;
  // 選んだ版。null は設定で決めたブランチの先頭
  documentRef: string | null;
  onRef: (ref: string | null) => void;
};

type Props = Pick<SearchProps, "client" | "io"> & {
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
            <DocumentRowLink to={documentTo(entry.path)} aria-current={entry.path === current ? "true" : undefined}>
              {entry.title}
              {entry.changed ? <span className="nd-docs-changed">{t("screens.documents.list.changed")}</span> : null}
            </DocumentRowLink>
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

/** 共有文書とリポジトリの文書の 2 つの節 */
export function DocumentSections({ shared, repository }: { shared: ReactNode; repository: ReactNode }) {
  const { t } = useI18n();
  return (
    <>
      <section data-section="shared">
        <h2>{t("screens.documents.sources.shared")}</h2>
        {shared}
      </section>
      <section data-section="repository">
        <h2>{t("screens.documents.sources.repository")}</h2>
        {repository}
      </section>
    </>
  );
}

/** 枠の左の列に出す文書の一覧（640 px 未満）。セッションの一覧の代わりに出すので、上にセッションへ戻る道を置く */
export function DocumentIndex(sections: { shared: ReactNode; repository: ReactNode }) {
  const { t } = useI18n();
  return (
    <nav className="nd-docs-list" aria-label={t("screens.documents.list.title")}>
      <Link className="nd-link-block" to={routePath("R2")} state={{ showList: true }}>
        {t("screens.documents.list.back")}
      </Link>
      <DocumentSections {...sections} />
    </nav>
  );
}

/** 「リポジトリの文書」の節の一番上に置く、リポジトリと版の選択 */
export function RepositoryPicker({ repositories, repository, onRepository, documentRef, onRef }: PickerProps) {
  const { t } = useI18n();
  return (
    <>
      {repositories.length < 2 ? null : (
        <SelectField label={t("screens.documents.list.repository")} value={repository} options={repositories.map((name) => ({ value: name, label: name }))} onChange={onRepository} />
      )}
      <DocumentRef current={documentRef} onChoose={onRef} />
    </>
  );
}

/** 一覧の「リポジトリの文書」の節の、選んだ版の文書 */
export function RepositoryList({ client, io, set, current, documentTo }: Props) {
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
    <>
      {set === null ? null : <DocumentSearch key={set.commit} client={client} io={io} set={set} source={set.repository} documentTo={documentTo} />}
      {notes.map((note) => (
        <p key={note} className="nd-note" role="note">
          {note}
        </p>
      ))}
      <Rows entries={listed} current={current} documentTo={documentTo} />
      {rest.length === 0 ? null : (
        <>
          <h3>{t("screens.documents.list.unlisted")}</h3>
          <Rows entries={rest} current={current} documentTo={documentTo} />
        </>
      )}
    </>
  );
}
