import type { ResultOf } from "@nd-factory/contracts/operation";
import { useMemo } from "react";
import { Link, useLocation } from "react-router";
import type { OpNamed, RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { documentsPath, myWorkPath } from "../../routes/route-table.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import type { OpenDocument } from "../documents/links.ts";
import { markdownTree } from "../documents/markdown.ts";
import { MarkdownView } from "../documents/markdown-view.tsx";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import { Button } from "../../ui/button.tsx";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { useMissionStart } from "./mission-start.tsx";
import { STATUS_TONES } from "./theme-list.tsx";
import { Exposed, Unread } from "./work-notes.tsx";

// R24 ndf-home のリポジトリのテーマ（docs/nd-factory/detail/work-repository.md）。つながらない間は、最後に受け取った theme.md を出す。
// 文書は、文書ビューア（R22）で読む。「このテーマで続ける」で、ミッションのセッションを始め、続きを頼む文を入力欄に入れる（mission-start.tsx）

type Theme = Extract<ResultOf<OpNamed<"themes.get">>, { ok: true }>["item"];
type Section = Theme["sections"][number];

const KINDS = ["aim", "decisions", "undecided", "next", "handed"] as const;

function Body({ markdown, open, projectId }: { markdown: string; open: OpenDocument; projectId: string }) {
  const { t } = useI18n();
  const tree = useMemo(() => markdownTree(markdown, t("screens.documents.footnotes")), [markdown, t]);
  return tree === null ? <p className="nd-plain">{markdown}</p> : <MarkdownView tree={tree} open={open} documentTo={(path, hash) => documentsPath(projectId, { path }, hash)} />;
}

// 決まった節はいつも同じ順に並べ、欠けた節も出す。知らない節は、その後ろに書いた順で出す
function shownSections(sections: readonly Section[]): Section[] {
  const known = KINDS.map((kind): Section => sections.find((s) => s.kind === kind) ?? { kind, heading: null, body: "" });
  return [...known, ...sections.filter((s) => s.kind === null)];
}

export function ThemeScreen({ client, io, params }: RouteScreenProps<"R24">) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const [projectId, themeId] = [params["projectId"] ?? "", params["themeId"] ?? ""];
  const spec = useMemo(
    (): ReadSpec<"R24", Theme | null> => ({
      reads: [{ op: "themes.get", item: { project_id: projectId, theme_id: themeId } }],
      snapshot: { kind: "theme", targetId: themeId },
      projectId,
      offline: "readable",
      returnTo,
      select: (parts) => (parts["themes.get"] ?? null) as Theme | null,
    }),
    [projectId, themeId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const theme = valueOf(read);
  const starter = useMissionStart(client, io, projectId);
  const online = io.online();
  const open = useMemo(() => (theme === null ? null : { repository: theme.repository, commit: theme.commit, path: theme.path, paths: new Set([theme.path, ...theme.documents.map((d) => d.path)]) }), [theme]);
  return (
    <>
      <p>
        <Link to={myWorkPath}>{t("screens.work.back")}</Link>
      </p>
      <TopBar title={theme?.name ?? t("routes.theme.title")} />
      {theme === null || open === null ? (
        <Unread read={read} />
      ) : (
        <div data-state="rows" data-theme={theme.path}>
          <Exposed set={theme} />
          <section data-part="theme-continue">
            {starter.fields}
            <p>
              <Button
                variant="primary"
                needsConnection={!online}
                disabled={!starter.ready}
                onClick={() => starter.start(theme.name, t("screens.work.mission.continuePrompt", { name: theme.name, path: theme.path }))}
              >
                {t("screens.work.mission.continue")}
              </Button>
            </p>
            <ActionNotes action={starter.action} online={online} />
            <AskDialog action={starter.action} />
          </section>
          <p className="nd-note">
            <StatusBadge tone={STATUS_TONES[theme.status]} labelKey={`screens.work.status.${theme.status}`} />{" "}
            {theme.updated_at === null ? null : (
              <>
                {t("screens.work.updated")} <TimeText iso={theme.updated_at} mode="absolute" />
              </>
            )}
          </p>
          {shownSections(theme.sections).map(({ kind, heading, body }, k) => (
            <section key={`${kind} ${k}`} data-section={kind ?? "other"}>
              <h2>{kind === null ? (heading ?? t("screens.work.noHeading")) : t(`screens.work.sections.${kind}`)}</h2>
              {body === "" ? (
                <p className="nd-note">{t("screens.work.nothing")}</p>
              ) : (
                <article className="nd-document">
                  <Body markdown={body} open={open} projectId={projectId} />
                </article>
              )}
            </section>
          ))}
          <section data-section="documents">
            <h2>{t("screens.work.documents")}</h2>
            {theme.documents.length === 0 ? (
              <p className="nd-note">{t("screens.work.noDocuments")}</p>
            ) : (
              <ul className="nd-queue">
                {theme.documents.map((d) => (
                  <li key={d.path} className="nd-queue-row">
                    <Link className="nd-link-block" to={documentsPath(projectId, { path: d.path })}>
                      {d.title}
                    </Link>
                    <span className="nd-note">{d.path}</span>
                  </li>
                ))}
              </ul>
            )}
            {theme.documents_omitted === 0 ? null : <p className="nd-note">{t("screens.work.documentsOmitted", { omitted: theme.documents_omitted })}</p>}
          </section>
        </div>
      )}
    </>
  );
}
