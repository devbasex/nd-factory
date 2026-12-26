import { useContext } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { EditorPanelId, SessionIds } from "../../ui/panels.ts";
import { idsOfPath } from "../frame/dock-places.ts";
import type { OpenFileRow } from "./editor-open-files.ts";
import { editorPathLabel, fileNameOf, fileTabHints, shortRepository } from "./editor-state.ts";
import { SessionFeedContext } from "./session-feed.ts";

// ファイルのタブに出す、名前・見分け・「●」（docs/nd-factory/editor-tabs.md の「タブ」）。パネルのタブと、スマートフォンの幅の題の行の一覧が使う

/** ファイルのタブに出す値。hint は同じ名前が並んだときの見分け、repo はリポジトリが 2 つ以上あるときの名前、place はツールチップと読み上げに出す、セッションの名前と場所 */
export type FileLabel = { readonly name: string; readonly hint: string | null; readonly repo: string | null; readonly dirty: boolean; readonly place: string; readonly session: string | null };

/** 開いているファイルごとの、タブに出す値。見分けは rows の中だけで比べる */
export function useFileLabels(rows: readonly OpenFileRow[], nameOf: (ids: SessionIds) => string | null): ReadonlyMap<EditorPanelId, FileLabel> {
  const { t } = useI18n();
  const { containers } = useContext(SessionFeedContext);
  const named = rows.map((row) => {
    const ids = idsOfPath(row.talk);
    return { ...row, session: row.session_id, sessionName: ids === null ? null : nameOf(ids) };
  });
  const hints = fileTabHints(named, t("local.editor.mainFolder"));
  return new Map(
    named.map(({ id, path, dirty, repo, hasRepos, session, sessionName }) => {
      const main = hasRepos ? (containers.find((one) => one.session_id === session)?.repository ?? null) : null;
      const inRepo = repo ?? main;
      const label = editorPathLabel(path, main);
      return [id, { name: fileNameOf(path), hint: hints.get(id) ?? null, repo: inRepo === null ? null : shortRepository(inRepo), dirty, place: sessionName === null ? label : t("local.editor.placeOf", { session: sessionName, path: label }), session: sessionName }];
    }),
  );
}

/** 見分けとリポジトリを添えた名前。ボタンの読み上げに使う */
export const hintedName = ({ name, hint, repo }: FileLabel): string => [name, hint, repo].filter((part) => part !== null).join(" ");

/** タブの題。読み上げに使い、見えている文字の後ろに場所を添える。unsaved は、保存していない変更があることの文言 */
export const tabTitle = (label: FileLabel, unsaved: string): string => [hintedName(label), ...(label.dirty ? [unsaved] : []), label.place].join(" ");

/** ファイルの名前と、見分け・リポジトリ・保存していない変更の印 */
export function FileLabelText({ label: { name, hint, repo, dirty } }: { label: FileLabel }) {
  const { t } = useI18n();
  return (
    <span data-part="file-label">
      {name}
      {hint === null ? null : <span className="nd-editor-hint"> {hint}</span>}
      {repo === null ? null : <span className="nd-editor-hint"> {repo}</span>}
      {dirty ? (
        <>
          <span aria-hidden="true"> ●</span>
          <span className="nd-visually-hidden"> {t("local.editor.unsaved")}</span>
        </>
      ) : null}
    </span>
  );
}
