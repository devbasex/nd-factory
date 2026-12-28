import { createContext, useContext, useMemo } from "react";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { useI18n } from "../../i18n/context.ts";
import { safetyResultOf, type SafetyFinding } from "../../transcript/safety.ts";
import type { AssistantBlock } from "../../transcript/types.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import type { LocalInput } from "./question-answer.tsx";

// 守りの検査の結果のカード（docs/nd-factory/beginner-mode.md の「止めるときに出すもの」）。受け止め・理由・別の道・次の一歩の順に出す。
// 「止める」の別の道は選べ、選ぶとその道で進める文を会話へ送る。AI が設計の表を書き換えて同じ所から続ける。
// 選んだ文は送信待ちの間は取り下げられるので、確認は出さない（指針の「モーダルやアラートボックスでの確認」）

type Block = Extract<AssistantBlock, { type: "tool_use" }>;

/** 手元の会話が渡す、別の道を選ぶ入口。送れない所（読むだけの会話）では null */
export type SafetyChoices = {
  inputs: readonly LocalInput[];
  online: boolean;
  busy: boolean;
  /** 選んだ道で進める文を会話へ送る */
  choose(text: string): void;
};

export const SafetyChoicesContext = createContext<SafetyChoices | null>(null);

/** 守りの検査の結果をカードで出すか（フィーチャートグル guide.safety_check）。値を読めていない間は出さない */
export function useSafetyCards(): boolean {
  return useContext(FeatureFlagsContext).get("guide.safety_check") === true;
}

function Alternatives({ finding }: { finding: SafetyFinding }) {
  const { t } = useI18n();
  const choices = useContext(SafetyChoicesContext);
  const textOf = (alternative: string) => t("local.safety.chooseText", { alternative, reason: finding.reason });
  // 送った文のうち、取り下げていない最後のものを選んだ道とする
  const chosen = choices?.inputs.filter((input) => input.question_id === null && input.state !== "withdrawn").findLast((input) => finding.alternatives.some((a) => input.answers[0] === textOf(a)));
  const picked = chosen === undefined ? null : (finding.alternatives.find((a) => chosen.answers[0] === textOf(a)) ?? null);
  const selectable = finding.level === "stop" && choices !== null && picked === null;
  return (
    <div data-part="alternatives">
      <p className="nd-note">{t("local.safety.alternatives")}</p>
      <ul>
        {finding.alternatives.map((alternative) => (
          <li key={alternative}>
            <span className="nd-plain">{alternative}</span>
            {selectable ? (
              <>
                {" "}
                <Button needsConnection={!choices.online} disabled={choices.busy} aria-label={t("local.safety.chooseLabel", { alternative })} onClick={() => choices.choose(textOf(alternative))}>
                  {t("local.safety.choose")}
                </Button>
              </>
            ) : null}
            {picked === alternative ? (
              <>
                {" "}
                <StatusBadge tone="done" labelKey="local.safety.chosen" />
              </>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Finding({ finding }: { finding: SafetyFinding }) {
  const { t } = useI18n();
  return (
    <div className="nd-safety-finding" data-level={finding.level} data-rule={finding.rule}>
      <p>{finding.level === "stop" ? <StatusBadge tone="stopped" labelKey="local.safety.stop" /> : <StatusBadge tone="waiting" labelKey="local.safety.care" />}</p>
      <p className="nd-plain" data-part="received">
        {finding.received}
      </p>
      <p className="nd-note">{t("local.safety.reason")}</p>
      <p className="nd-plain" data-part="reason">
        {finding.reason}
      </p>
      {finding.where === null ? null : <p className="nd-note">{t("local.safety.where", { where: finding.where })}</p>}
      <Alternatives finding={finding} />
      <p className="nd-note">{t("local.safety.nextStep")}</p>
      <p className="nd-plain" data-part="next-step">
        {finding.nextStep}
      </p>
    </div>
  );
}

/** 守りの検査の結果。カードに出せない結果なら null を返し、呼び出し元がふつうのツールの行で出す */
export function SafetyCard({ block }: { block: Block }) {
  const { t } = useI18n();
  const result = useMemo(() => safetyResultOf(block.result), [block.result]);
  if (result === null) return null;
  return (
    <section className="nd-safety-card" data-verdict={result.verdict} aria-label={t("local.safety.title")}>
      <p className="nd-note">{result.verdict === "stop" ? t("local.safety.stopped") : t("local.safety.cared")}</p>
      {result.findings.map((finding, i) => (
        <Finding key={i} finding={finding} />
      ))}
    </section>
  );
}
