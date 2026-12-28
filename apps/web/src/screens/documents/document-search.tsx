import type { ResultOf } from "@nd-factory/contracts/operation";
import { SHARED_DOCUMENTS } from "@nd-factory/contracts/operations";
import { type FormEvent, useId, useMemo, useState } from "react";
import type { OpNamed, RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { useUnsaved } from "../../ui/draft.ts";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import type { DocumentSet } from "./document-list.tsx";
import { DocumentRowLink } from "./document-row-link.tsx";

// 開いている版の文書の検索。語は URL に置かない（配信の記録に残さないため）

type Found = Extract<ResultOf<OpNamed<"documents.search">>, { ok: true }>["item"];
// source は探す先。リポジトリの名前か SHARED_DOCUMENTS
export type SearchProps = Pick<RouteScreenProps<"R22">, "client" | "io"> & { set: DocumentSet; source: string; documentTo: (path: string) => string };

function Results({ client, io, set, source, documentTo, query }: SearchProps & { query: string }) {
  const { t } = useI18n();
  const { project_id, commit, pull_request } = set;
  const pull = pull_request?.number;
  const spec = useMemo(
    (): ReadSpec<"R22", Found | null> => ({
      reads: [{ op: "documents.search", item: { project_id, repository: source, commit, query, ...(pull === undefined ? {} : { pull_request: pull }) } }],
      projectId: project_id,
      offline: "unreadable",
      returnTo: documentTo(""),
      select: (parts) => (parts["documents.search"] ?? null) as Found | null,
    }),
    [project_id, source, commit, pull, query, documentTo],
  );
  const read = useScreenRead(spec, client, io);
  const found = valueOf(read);
  if (read.kind === "error") return <ErrorNotice code={read.reason ?? "unavailable"} onRetry={read.reload} />;
  if (read.kind === "offline") return <p className="nd-note">{t("state.offlineNotCached")}</p>;
  if (read.kind === "notFound") return <ErrorNotice code="not_found" />;
  if (found === null) return <Loading />;
  return (
    <>
      <p className="nd-note" role="status">
        {t("screens.documents.search.count", { count: found.matches.length })}
      </p>
      {found.truncated ? <p className="nd-note">{t("screens.documents.search.truncated")}</p> : null}
      {found.unsearched === 0 ? null : <p className="nd-note">{t("screens.documents.search.unsearched", { count: found.unsearched })}</p>}
      <ul>
        {found.matches.map(({ path, title, excerpt }) => (
          <li key={path}>
            <DocumentRowLink to={documentTo(path)} className="nd-docs-match">
              <strong>{title}</strong>
              {source === SHARED_DOCUMENTS ? null : <span className="nd-note">{path}</span>}
              {excerpt === null ? null : (
                <span>
                  {excerpt.before}
                  <mark>{excerpt.hit}</mark>
                  {excerpt.after}
                </span>
              )}
            </DocumentRowLink>
          </li>
        ))}
      </ul>
    </>
  );
}

export function DocumentSearch(props: SearchProps) {
  const { t } = useI18n();
  const id = useId();
  const [text, setText] = useState("");
  const [query, setQuery] = useState<string | null>(null);
  useUnsaved(text !== "");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const next = text.trim();
    setQuery(next === "" ? null : next);
  };
  return (
    <section className="nd-docs-search">
      <form role="search" onSubmit={submit}>
        <div className="nd-field">
          <label htmlFor={id}>{t(props.source === SHARED_DOCUMENTS ? "screens.documents.shared.search" : "screens.documents.search.label")}</label>
          <input id={id} type="search" autoComplete="off" maxLength={200} value={text} onChange={(event) => setText(event.target.value)} />
        </div>
        <Button type="submit">{t("screens.documents.search.submit")}</Button>
        {query === null ? null : (
          <Button
            onClick={() => {
              setText("");
              setQuery(null);
            }}
          >
            {t("screens.documents.search.clear")}
          </Button>
        )}
      </form>
      {query === null ? null : <Results key={query} {...props} query={query} />}
    </section>
  );
}
