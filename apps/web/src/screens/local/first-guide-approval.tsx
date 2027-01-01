import type { RepositoryFacts } from "@nd-factory/contracts/rows/local";
import { useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";

// 承認の範囲の選び方（docs/nd-factory/first-guide.md の「承認の範囲の選び方」）。選ぶ前に、人がどこで承認するかを 3 つとも言葉で出す。
// 案内の行を知らない部品で、ほかのページからも使える

export type ApprovalPhase = NonNullable<RepositoryFacts["phase"]>;
export const APPROVAL_PHASES = ["initial", "early", "production"] as const satisfies readonly ApprovalPhase[];

type ChoiceProps = {
  /** NDF が勧める範囲。まだ届いていなければ undefined で、勧めも初めの選択も付けない */
  recommended: ApprovalPhase | undefined;
  /** 範囲を変えるよう会話へ頼めない理由 */
  blocked: MessageKey | null;
  busy: boolean;
  onChoose: (phase: ApprovalPhase) => void;
};

/** 選んで進めても設定は変わらない。会話で人が答え、AI の作った Pull Request を人がマージすると決まる */
export function ApprovalChoice({ recommended, blocked, busy, onChoose }: ChoiceProps) {
  const { t } = useI18n();
  const [picked, setPicked] = useState<ApprovalPhase | null>(null);
  const chosen = picked ?? recommended ?? null;
  return (
    <div data-part="approval-choice">
      <p>{t("local.guide.approval.lead")}</p>
      <p>{t("local.guide.approval.always")}</p>
      <div className="nd-starts">
        {APPROVAL_PHASES.map((phase) => (
          <button key={phase} type="button" className="nd-start" data-phase={phase} aria-pressed={chosen === phase} onClick={() => setPicked(phase)}>
            <span>
              <b>{t(`local.guide.phase.${phase}.name`)}</b> <small>{t(`local.guide.phase.${phase}.who`)}</small>
            </span>
            <span>{t(`local.guide.phase.${phase}.where`)}</span>
            {phase === recommended ? <small>{t("local.guide.approval.recommended")}</small> : null}
          </button>
        ))}
      </div>
      <p className="nd-note">{t("local.guide.approval.after")}</p>
      {blocked === null ? null : <p className="nd-note">{t(blocked)}</p>}
      {chosen === null ? null : (
        <p>
          <Button variant="primary" disabled={blocked !== null || busy} onClick={() => onChoose(chosen)}>
            {t("local.guide.approval.proceed", { phase: t(`local.guide.phase.${chosen}.name`) })}
          </Button>
        </p>
      )}
    </div>
  );
}
