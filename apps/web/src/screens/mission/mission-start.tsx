import type { MessageFeature } from "@nd-factory/contracts/feature-flags";
import { SCENARIOS, textIn } from "@nd-factory/contracts/onboarding";
import { useContext, useMemo, useState } from "react";
import { Link } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { myWorkPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { SessionFeedContext } from "../local/session-feed.ts";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import type { ThemeSet } from "../work/theme-list.tsx";
import { Unread } from "../work/work-notes.tsx";
import { MaterialLine } from "./material-line.tsx";
import { MissionScenarioSection } from "./mission-scenarios.tsx";

// ミッションのセッションの開始のページ（docs/nd-factory/mission-work.md の「今のページの扱い」）。会話にまだ人の発言が無い間、入力欄の上に出す。
// 前回の続き・ほかのテーマ・考える材料・新しく考えはじめるを並べる。押すと頼む文を入力欄に入れるだけで、送らない。
// トグル onboarding が On なら、新しく考えはじめる所を「新しく作る」に広げてシナリオを並べ、押すとすぐ会話へ送る（docs/nd-factory/onboarding.md の「入口」）。
// トグル mission_scenarios が On なら、その下に「設定を進める」を並べる

/** 前回の続きの下に並べるテーマの数 */
const OTHER_THEMES = 5;

type Theme = ThemeSet["themes"][number];

// 最後に触った新しい順。中身を読めないテーマ（problem のあるもの）は後ろに置く
const byTouched = (a: Theme, b: Theme): number => Number(a.problem !== null) - Number(b.problem !== null) || (b.updated_at ?? "").localeCompare(a.updated_at ?? "");

// onSend は会話へすぐ送る。送れなければ、送る文を入力欄へ戻す
type StartProps = { client: RouteClient<"R17">; io: ScreenIo; projectId: string; onFill: (text: string) => void; onSend: (text: string, feature: MessageFeature) => void; busy: boolean };

export function MissionStartPanel({ client, io, projectId, onFill, onSend, busy }: StartProps) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const flags = useContext(FeatureFlagsContext);
  const making = flags.get("onboarding") === true;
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
      {making ? (
        <NewMaking online={io.online()} busy={busy} onSend={onSend} onThink={() => onFill(t("screens.mission.newPrompt"))} />
      ) : (
        <section aria-label={t("screens.mission.newTitle")} data-part="new-thinking">
          <h3>{t("screens.mission.newTitle")}</h3>
          <p className="nd-note">{t("screens.mission.newLead")}</p>
          <Button onClick={() => onFill(t("screens.mission.newPrompt"))}>{t("screens.mission.newAction")}</Button>
        </section>
      )}
      {flags.get("mission_scenarios") === true ? <MissionScenarioSection online={io.online()} busy={busy} onSend={onSend} /> : null}
    </section>
  );
}

type MakingProps = { online: boolean; busy: boolean; onSend: (text: string, feature: MessageFeature) => void; onThink: () => void };

/** 「新しく作る」。シナリオを押すと、シナリオの名前と ID と、書いてあれば作りたいものを、その場で会話へ送る。新しい API は使わない */
function NewMaking({ online, busy, onSend, onThink }: MakingProps) {
  const { t, locale } = useI18n();
  const [wish, setWish] = useState("");
  const start = (name: string, id: string) => {
    const head = t("screens.mission.scenarioPrompt", { name, id });
    onSend(wish.trim() === "" ? head : `${head}\n${t("screens.mission.wishLine", { text: wish.trim() })}`, "onboarding");
  };
  return (
    <section aria-label={t("screens.mission.makeTitle")} data-part="new-making">
      <h3>{t("screens.mission.makeTitle")}</h3>
      <p className="nd-note">{t("screens.mission.makeLead")}</p>
      <TextField label={t("screens.mission.wish")} value={wish} onChange={setWish} multiline />
      <ul className="nd-queue">
        {SCENARIOS.map((scenario) => {
          const name = textIn(scenario.name, locale);
          return (
            <li key={scenario.id} className="nd-queue-row" data-scenario={scenario.id}>
              <Button variant="primary" needsConnection={!online} disabled={busy} onClick={() => start(name, scenario.id)}>
                {name}
              </Button>
              <span className="nd-note">{textIn(scenario.summary, locale)}</span>
            </li>
          );
        })}
      </ul>
      <Button onClick={onThink}>{t("screens.mission.newAction")}</Button>
    </section>
  );
}
