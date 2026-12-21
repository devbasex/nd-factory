import { useContext, useMemo } from "react";
import { Link } from "react-router";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { myWorkPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { SessionFeedContext } from "../local/session-feed.ts";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import type { ThemeSet } from "../work/theme-list.tsx";
import { Unread } from "../work/work-notes.tsx";
import { MaterialLine } from "./material-line.tsx";

// ミッションのセッションの開始のページ（docs/nd-factory/mission-work.md の「今のページの扱い」）。会話にまだ人の発言が無い間、入力欄の上に出す。
// 前回の続き・ほかのテーマ・考える材料・新しく考えはじめるを並べる。押すと頼む文を入力欄に入れるだけで、送らない

/** 前回の続きの下に並べるテーマの数 */
const OTHER_THEMES = 5;

type Theme = ThemeSet["themes"][number];

// 最後に触った新しい順。中身を読めないテーマ（problem のあるもの）は後ろに置く
const byTouched = (a: Theme, b: Theme): number => Number(a.problem !== null) - Number(b.problem !== null) || (b.updated_at ?? "").localeCompare(a.updated_at ?? "");

type StartProps = { client: RouteClient<"R17">; io: ScreenIo; projectId: string; onFill: (text: string) => void };

export function MissionStartPanel({ client, io, projectId, onFill }: StartProps) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const spec = useMemo(
    (): ReadSpec<"R17", ThemeSet | null> => ({
      reads: [{ op: "themes.list", item: { project_id: projectId } }],
      snapshot: { kind: "themes", targetId: projectId },
      projectId,
      offline: "readable",
      returnTo: "/",
      select: (parts) => ((parts["themes.list"] ?? []) as ThemeSet[])[0] ?? null,
    }),
    [projectId],
  );
  const read = useScreenRead(spec, client, io);
  const set = valueOf(read);
  const proceed = (theme: Theme) => onFill(t("screens.work.mission.continuePrompt", { name: theme.name, path: theme.path }));
  const [first, ...rest] = set === null ? [] : set.themes.filter((theme) => theme.status !== "done" && theme.problem === null).sort(byTouched);
  return (
    <section className="nd-wl" data-part="mission-start">
      {set === null ? (
        <Unread read={read} />
      ) : first === undefined ? (
        <p data-part="no-themes">{t("screens.work.noThemes")}</p>
      ) : (
        <>
          <article className="nd-mission-continue" data-part="continue" data-theme={first.path}>
            <p className="nd-note">{t("screens.mission.continue")}</p>
            <h2>{first.name}</h2>
            {first.latest_decision === null ? null : <p>{t("screens.work.latest", { text: first.latest_decision })}</p>}
            {first.next === null ? null : <p>{t("screens.work.next", { text: first.next })}</p>}
            <Button variant="primary" onClick={() => proceed(first)}>
              {t("screens.mission.open")}
            </Button>
          </article>
          {rest.length === 0 ? null : (
            <section aria-label={t("screens.mission.others")} data-part="other-themes">
              <h3>{t("screens.mission.others")}</h3>
              <ul className="nd-queue">
                {rest.slice(0, OTHER_THEMES).map((theme) => (
                  <li key={theme.path} className="nd-queue-row" data-theme={theme.path}>
                    <button type="button" className="nd-link-block" onClick={() => proceed(theme)}>
                      {theme.name}
                    </button>
                    {theme.next === null ? null : <span className="nd-note">{t("screens.work.next", { text: theme.next })}</span>}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      <p>
        <Link to={myWorkPath}>{t("screens.mission.allThemes")}</Link>
      </p>
      <MaterialLine feed={feed} themes={set?.themes ?? null} workProjectId={projectId} now={io.clock.epochMs()} />
      <section aria-label={t("screens.mission.newTitle")} data-part="new-thinking">
        <h3>{t("screens.mission.newTitle")}</h3>
        <p className="nd-note">{t("screens.mission.newLead")}</p>
        <Button onClick={() => onFill(t("screens.mission.newPrompt"))}>{t("screens.mission.newAction")}</Button>
      </section>
    </section>
  );
}
