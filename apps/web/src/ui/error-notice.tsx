import { useContext, useEffect } from "react";
import { useI18n } from "../i18n/context.ts";
import { reasonKey } from "../i18n/translate.ts";
import { rememberShownError } from "../offline/front-failures.ts";
import { Button } from "./button.tsx";
import { FailureSteps } from "./failure-steps.tsx";
import { ReportProblemContext } from "./report-problem.ts";

export type ErrorNoticeProps = { code: string; onRetry?: () => void };

// 理由のコードは翻訳した文で出し、コードの文字列は data-reason と、ビギナーモードの畳んだ「詳しい記録」にだけ置く
export function ErrorNotice({ code, onRetry }: ErrorNoticeProps) {
  const { t, guideMode } = useI18n();
  const report = useContext(ReportProblemContext);
  useEffect(() => rememberShownError({ code, key: reasonKey(code) }), [code]);
  const retry = onRetry === undefined ? null : <Button onClick={onRetry}>{t("common.retry")}</Button>;
  const tell = report === null ? null : <Button onClick={report}>{t("report.open")}</Button>;
  const nextKey = retry !== null ? "failure.nextRetry" : tell !== null ? "failure.nextReport" : "failure.nextCheck";
  return (
    <section className="nd-error" data-state="error" data-reason={code} role="alert">
      {guideMode === "beginner" ? (
        <FailureSteps happened={t(reasonKey(code))} next={t(nextKey)} action={retry ?? tell} code={code} more={retry === null ? null : tell} />
      ) : (
        <>
          <p>{t(reasonKey(code))}</p>
          {retry}
          {tell}
        </>
      )}
    </section>
  );
}
