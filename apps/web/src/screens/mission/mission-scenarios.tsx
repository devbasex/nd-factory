import type { MessageFeature } from "@nd-factory/contracts/feature-flags";
import { textIn } from "@nd-factory/contracts/onboarding";
import MISSION_SCENARIOS from "@nd-factory/contracts/generated/mission-scenarios.json";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { FormDialog } from "../../ui/form-dialog.tsx";

// 「設定を進める」（docs/nd-factory/mission-scenarios.md）。Skill の頭の値から生成したミッションシナリオの一覧を、ミッションのセッションの
// 開始のページと、会話の見出しの「⋯」から開くダイアログに出す。押すと Skill を起動する文を会話へ送るだけで、設定は変えない。
// 出すかどうか（フィーチャートグル mission_scenarios）は、呼び手が決める

type ListProps = { online: boolean; busy: boolean; onSend: (text: string, feature: MessageFeature) => void };

function MissionScenarioList({ online, busy, onSend }: ListProps) {
  const { locale } = useI18n();
  return (
    <ul className="nd-queue">
      {MISSION_SCENARIOS.map(({ id, name, summary }) => (
        <li key={id} className="nd-queue-row" data-mission-scenario={id}>
          {/* nd-factory は、手順書を置くプラグインの名前（data/mission-scenarios/.claude-plugin/plugin.json） */}
          <Button variant="primary" needsConnection={!online} disabled={busy} onClick={() => onSend(`/nd-factory:${id}`, "mission_scenarios")}>
            {textIn(name, locale)}
          </Button>
          <span className="nd-note">{textIn(summary, locale)}</span>
        </li>
      ))}
    </ul>
  );
}

/** 開始のページの「設定を進める」 */
export function MissionScenarioSection(props: ListProps) {
  const { t } = useI18n();
  return (
    <section aria-label={t("screens.mission.setupTitle")} data-part="mission-scenarios">
      <h3>{t("screens.mission.setupTitle")}</h3>
      <p className="nd-note">{t("screens.mission.setupLead")}</p>
      <MissionScenarioList {...props} />
    </section>
  );
}

/** 「⋯」の「設定を進める」が開くダイアログ。選ぶと閉じて送る */
export function MissionScenarioDialog({ onSend, onClose, ...rest }: ListProps & { onClose: () => void }) {
  const { t } = useI18n();
  return (
    <FormDialog open title={t("screens.mission.setupTitle")} body={t("screens.mission.setupLead")} closeLabel={t("common.close")} onClose={onClose}>
      <MissionScenarioList
        {...rest}
        onSend={(text, feature) => {
          onClose();
          onSend(text, feature);
        }}
      />
    </FormDialog>
  );
}
