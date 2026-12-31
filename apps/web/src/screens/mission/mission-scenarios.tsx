import type { MessageFeature } from "@nd-factory/contracts/feature-flags";
import MISSION_SCENARIOS from "@nd-factory/contracts/generated/mission-scenarios.json";
import { SCENARIOS, textIn } from "@nd-factory/contracts/onboarding";
import { type ReactNode, useContext, useId, useState } from "react";
import { FeatureFlagsContext, type FeatureFlagValues } from "../../app/feature-flags.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { TextField } from "../../ui/text-field.tsx";

// サブパネルの「シナリオ」（docs/nd-factory/mission-scenarios.md の「フロントの一覧」）。ミッションのセッションで選べる、「新しく作成」のシナリオ
// （トグル onboarding）と「設定を進める」のミッションシナリオ（トグル mission_scenarios）を並べる。押すと、始める文を会話へ送るだけで、設定は変えない

type MissionContainer = { consultation?: { mission?: boolean } | null };

/** そのセッションに「シナリオ」を出すか。ほかのセッションには手順書を置かない */
export const hasScenarioPanel = (container: MissionContainer | null | undefined, flags: FeatureFlagValues): boolean =>
  container?.consultation?.mission === true && (flags.get("onboarding") === true || flags.get("mission_scenarios") === true);

type SendProps = {
  // 今は始められない理由。始められるなら null
  blocked: MessageKey | null;
  // 会話へ文を送っている途中か
  sending: boolean;
  onSend: (text: string, feature: MessageFeature) => void;
};

/** 「シナリオ」の中身 */
export function ScenarioPanel(props: SendProps) {
  const { t } = useI18n();
  const flags = useContext(FeatureFlagsContext);
  const note = useId();
  const { blocked } = props;
  const list = { ...props, note: blocked === null ? undefined : note };
  return (
    <div className="nd-scenarios" data-part="scenarios">
      {blocked === null ? null : (
        <p className="nd-note" id={note} data-part="scenarios-blocked">
          {t(blocked)}
        </p>
      )}
      {flags.get("onboarding") === true ? <NewMaking {...list} /> : null}
      {flags.get("mission_scenarios") === true ? <SetupScenarios {...list} /> : null}
    </div>
  );
}

type ListProps = SendProps & { note: string | undefined };
type RowProps = Pick<ListProps, "blocked" | "sending" | "note"> & { name: string; summary: string; expanded?: boolean; onPress: () => void };

/** 一覧の 1 行。名前と短い説明を 1 行に並べ、入りきらない説明は省く */
function ScenarioRow({ name, summary, blocked, sending, note, expanded, onPress }: RowProps) {
  return (
    <button type="button" className="nd-scenario-row" title={summary} disabled={blocked !== null || sending} aria-describedby={note} aria-expanded={expanded} onClick={onPress}>
      <strong>{name}</strong>
      <span className="nd-note">{summary}</span>
    </button>
  );
}

function ScenarioSection({ title, lead, part, children }: { title: string; lead: string; part: string; children: ReactNode }) {
  return (
    <section aria-label={title} data-part={part}>
      <h3>{title}</h3>
      <p className="nd-note">{lead}</p>
      <ul className="nd-queue">{children}</ul>
    </section>
  );
}

/** 「新しく作成」。行を選ぶと作りたいものの欄が開き、「始める」で、シナリオの名前と ID と、書いてあれば作りたいものを会話へ送る */
function NewMaking({ onSend, ...row }: ListProps) {
  const { t, locale } = useI18n();
  const [chosen, setChosen] = useState<string | null>(null);
  const [wish, setWish] = useState("");
  const start = (name: string, id: string) => {
    const head = t("screens.mission.scenarioPrompt", { name, id });
    onSend(wish.trim() === "" ? head : `${head}\n${t("screens.mission.wishLine", { text: wish.trim() })}`, "onboarding");
  };
  return (
    <ScenarioSection title={t("screens.mission.makeTitle")} lead={t("screens.mission.makeLead")} part="new-making">
      {SCENARIOS.map((scenario) => {
        const name = textIn(scenario.name, locale);
        const expanded = chosen === scenario.id;
        return (
          <li key={scenario.id} data-scenario={scenario.id}>
            <ScenarioRow {...row} name={name} summary={textIn(scenario.summary, locale)} expanded={expanded} onPress={() => setChosen(expanded ? null : scenario.id)} />
            {expanded ? (
              <div className="nd-scenario-wish">
                <TextField label={t("screens.mission.wish")} value={wish} onChange={setWish} multiline />
                <Button variant="primary" disabled={row.blocked !== null || row.sending} aria-describedby={row.note} onClick={() => start(name, scenario.id)}>
                  {t("screens.mission.makeStart")}
                </Button>
              </div>
            ) : null}
          </li>
        );
      })}
    </ScenarioSection>
  );
}

/** 「設定を進める」。Skill の頭の値から生成した一覧で、トグルを持つ手順書は On のときだけ出す。行を押すと Skill を起動する文を送る */
function SetupScenarios({ onSend, ...row }: ListProps) {
  const { t, locale } = useI18n();
  const flags = useContext(FeatureFlagsContext);
  return (
    <ScenarioSection title={t("screens.mission.setupTitle")} lead={t("screens.mission.setupLead")} part="mission-scenarios">
      {MISSION_SCENARIOS.filter(({ feature }) => feature === null || flags.get(feature) === true).map(({ id, name, summary }) => (
        <li key={id} data-mission-scenario={id}>
          {/* nd-factory は、手順書を置くプラグインの名前（data/mission-scenarios/.claude-plugin/plugin.json） */}
          <ScenarioRow {...row} name={textIn(name, locale)} summary={textIn(summary, locale)} onPress={() => onSend(`/nd-factory:${id}`, "mission_scenarios")} />
        </li>
      ))}
    </ScenarioSection>
  );
}
