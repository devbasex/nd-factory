import type { ReactNode } from "react";
import { useI18n } from "../i18n/context.ts";
import { GuideText } from "./guide-text.tsx";

export type FailureStepsProps = {
  happened: string;
  next: string;
  /** 次にすることのボタン。多くて 1 つ */
  action?: ReactNode;
  /** 理由のコード。畳んだ「詳しい記録」に出す */
  code?: string | null;
  /** 「詳しい記録」に添えるもの */
  more?: ReactNode;
};

/** ビギナーモードの失敗の説明。起きたこと・次にすること・畳んだ詳しい記録の順（docs/nd-factory/beginner-mode.md の「変わるもの」）。包む要素と role は呼ぶ側が持つ */
export function FailureSteps({ happened, next, action, code = null, more }: FailureStepsProps) {
  const { t } = useI18n();
  return (
    <div className="nd-failure">
      <dl>
        <dt>{t("failure.happened")}</dt>
        <dd data-part="failure-happened">
          <GuideText text={happened} />
        </dd>
        <dt>{t("failure.next")}</dt>
        <dd data-part="failure-next">
          <p>{next}</p>
          {action}
        </dd>
      </dl>
      {code === null ? null : (
        <details data-part="failure-record">
          <summary>{t("failure.record")}</summary>
          <p>{t("failure.code", { code })}</p>
          {more}
        </details>
      )}
    </div>
  );
}
