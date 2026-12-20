import { newId } from "@nd-factory/core/ids";
import { useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { documentsPath, themePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { StatusBadge, type StatusBadgeProps } from "../../ui/status-badge.tsx";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { newThemeFolder, useConsultStart } from "./consult.tsx";
import { Exposed, Unread } from "./work-notes.tsx";

// ndf-home のリポジトリのテーマの一覧と、まだテーマにしていないフォルダ。つながらない間は、最後に受け取った一覧を出す。
// 「テーマにする」と「新しく考えはじめる」は、新しいテーマの ID で相談を始め、AI が書いた theme.md の案を人がテーマの画面で読んでから文書に書く

export type ThemeSet = ListRow<"themes.list">;
type Theme = ThemeSet["themes"][number];

export const STATUS_TONES: Record<Theme["status"], StatusBadgeProps["tone"]> = { active: "running", paused: "neutral", done: "done" };

function ThemeRow({ projectId, theme }: { projectId: string; theme: Theme }) {
  const { t } = useI18n();
  const id = theme.problem === null ? theme.theme_id : null;
  return (
    <li className="nd-queue-row" data-theme={theme.path}>
      {id === null ? <span>{theme.name}</span> : <Link className="nd-link-block" to={themePath(projectId, id)}>{theme.name}</Link>}
      <StatusBadge tone={STATUS_TONES[theme.status]} labelKey={`screens.work.status.${theme.status}`} />
      {theme.problem === null ? null : (
        <>
          <span role="note">{t(`screens.work.problem.${theme.problem}`)}</span>
          <Link to={documentsPath(projectId, { path: theme.path })}>{t("screens.work.openFile")}</Link>
        </>
      )}
      {theme.latest_decision === null ? null : <span className="nd-note">{t("screens.work.latest", { text: theme.latest_decision })}</span>}
      {theme.next === null ? null : <span className="nd-note">{t("screens.work.next", { text: theme.next })}</span>}
      {theme.updated_at === null ? null : (
        <span className="nd-note">
          {t("screens.work.updated")} <TimeText iso={theme.updated_at} mode="absolute" />
        </span>
      )}
    </li>
  );
}

export function ThemeList({ client, io, projectId }: { client: RouteClient<"R14">; io: ScreenIo; projectId: string }) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const spec = useMemo(
    (): ReadSpec<"R14", ThemeSet | null> => ({
      reads: [{ op: "themes.list", item: { project_id: projectId } }],
      snapshot: { kind: "themes", targetId: projectId },
      projectId,
      offline: "readable",
      returnTo,
      select: (parts) => ((parts["themes.list"] ?? []) as ThemeSet[])[0] ?? null,
    }),
    [projectId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const set = valueOf(read);
  const starter = useConsultStart(client, io, projectId);
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const online = io.online();
  // 新しいテーマの ID で相談を始め、テーマの画面へ移る
  const begin = (folder: string) => {
    const themeId = newId("thm", io.clock);
    starter.start(themeId, folder, () => navigate(themePath(projectId, themeId)));
  };
  const newFolder = newThemeFolder(name, io.clock.epochMs());
  if (set === null) return <Unread read={read} />;
  return (
    <div data-section="work-themes">
      <Exposed set={set} />
      <p className="nd-note">{set.repository}</p>
      <section aria-label={t("screens.work.themes")}>
        <h2>{t("screens.work.themes")}</h2>
        {set.themes.length === 0 ? (
          <p>{t("screens.work.noThemes")}</p>
        ) : (
          <ul className="nd-queue">
            {set.themes.map((theme) => (
              <ThemeRow key={theme.path} projectId={projectId} theme={theme} />
            ))}
          </ul>
        )}
        {set.themes_omitted === 0 ? null : <p className="nd-note">{t("screens.work.themesOmitted", { omitted: set.themes_omitted })}</p>}
      </section>
      {set.folders.length === 0 ? null : (
        <section aria-label={t("screens.work.folders")}>
          <h2>{t("screens.work.folders")}</h2>
          <ul className="nd-queue">
            {set.folders.map((folder) => (
              <li key={folder.path} className="nd-queue-row" data-folder={folder.path}>
                <Link className="nd-link-block" to={documentsPath(projectId, { path: folder.first })}>
                  {folder.path === "." ? t("screens.work.folderRoot") : folder.path}
                </Link>
                <span className="nd-note">{t("screens.work.folderDocuments", { documents: folder.documents })}</span>
                <Button needsConnection={!online} disabled={!starter.ready} onClick={() => begin(folder.path)}>
                  {t("screens.work.consult.makeTheme")}
                </Button>
              </li>
            ))}
          </ul>
          {set.folders_omitted === 0 ? null : <p className="nd-note">{t("screens.work.foldersOmitted", { omitted: set.folders_omitted })}</p>}
        </section>
      )}
      {set.truncated ? <p className="nd-note">{t("screens.work.truncated")}</p> : null}
      <section aria-label={t("screens.work.consult.begin")} data-section="work-begin">
        <h2>{t("screens.work.consult.begin")}</h2>
        <p className="nd-note">{t("screens.work.consult.beginLead")}</p>
        <TextField label={t("screens.work.consult.name")} value={name} onChange={setName} />
        {newFolder === null ? null : <p className="nd-note">{t("screens.work.consult.folder", { folder: newFolder })}</p>}
        {starter.fields}
        <p>
          <Button variant="primary" needsConnection={!online} disabled={!starter.ready || newFolder === null} onClick={() => newFolder !== null && begin(newFolder)}>
            {t("screens.work.consult.beginStart")}
          </Button>
        </p>
      </section>
      <ActionNotes action={starter.action} online={online} />
      <AskDialog action={starter.action} />
    </div>
  );
}
