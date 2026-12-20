import type { ResultOf } from "@nd-factory/contracts/operation";
import { useCallback, useContext, useMemo, useState } from "react";
import { Link, useLocation } from "react-router";
import type { OpNamed, RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { documentsPath, myWorkPath } from "../../routes/route-table.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { Button } from "../../ui/button.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import type { OpenDocument } from "../documents/links.ts";
import { markdownTree } from "../documents/markdown.ts";
import { MarkdownView } from "../documents/markdown-view.tsx";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { ConsultPane, consultationOf } from "./consult.tsx";
import { STATUS_TONES } from "./theme-list.tsx";
import { Exposed, Unread } from "./work-notes.tsx";

// R24 ndf-home のリポジトリのテーマ（docs/nd-factory/detail/work-repository.md）。つながらない間は、最後に受け取った theme.md を出す。
// 文書は、文書ビューア（R22）で読む。右に AI との相談を置く（consult.tsx）。狭い画面では、文書と相談を切り替える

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

export function ThemeScreen({ client, io, frame, self, params }: RouteScreenProps<"R24">) {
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
  const feed = useContext(SessionFeedContext);
  // 新しいテーマは、「文書に書く」まで GitHub に theme.md が無い。相談があれば、見つからないとは出さない
  const unwritten = read.kind === "notFound" && consultationOf(feed.containers, projectId, themeId) !== null;
  const theme = valueOf(read);
  const open = useMemo(() => (theme === null ? null : { repository: theme.repository, commit: theme.commit, path: theme.path, paths: new Set([theme.path, ...theme.documents.map((d) => d.path)]) }), [theme]);
  // 狭い画面で出す側。広い画面では両方を出す
  const [side, setSide] = useState<"doc" | "talk">("doc");
  const reload = read.reload;
  const onPushed = useCallback(() => reload(), [reload]);
  // 既存のプロジェクトへ渡す文に書いてはいけない、ndf-home のリポジトリとテーマのパス
  const work = useMemo(() => (theme === null ? null : { repository: theme.repository, paths: [theme.path, theme.path.split("/").slice(0, -1).join("/"), ...theme.documents.map((d) => d.path)] }), [theme]);
  return (
    <>
      <p>
        <Link to={myWorkPath}>{t("screens.work.back")}</Link>
      </p>
      <TopBar title={theme?.name ?? t("routes.theme.title")} />
      <p className="nd-theme-sides" role="group" aria-label={t("screens.work.consult.sides")}>
        <Button aria-pressed={side === "doc"} onClick={() => setSide("doc")}>
          {t("screens.work.consult.sideDoc")}
        </Button>
        <Button aria-pressed={side === "talk"} onClick={() => setSide("talk")}>
          {t("screens.work.consult.sideTalk")}
        </Button>
      </p>
      <div className="nd-theme-split" data-side={side}>
        <div className="nd-theme-doc">
      {unwritten ? (
        <p className="nd-note" data-part="theme-unwritten">
          {t("screens.work.consult.unwritten")}
        </p>
      ) : theme === null || open === null ? (
        <Unread read={read} />
      ) : (
        <div data-state="rows" data-theme={theme.path}>
          <Exposed set={theme} />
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
        </div>
        <aside className="nd-theme-talk" aria-label={t("screens.work.consult.title")}>
          <h2>{t("screens.work.consult.title")}</h2>
          {read.kind === "loading" || read.kind === "error" ? null : <ConsultPane client={client} io={io} frame={frame} self={self} projectId={projectId} themeId={themeId} onPushed={onPushed} work={work} />}
        </aside>
      </div>
    </>
  );
}
