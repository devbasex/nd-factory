import { useContext, useEffect } from "react";
import { useI18n } from "../i18n/context.ts";
import { reasonKey } from "../i18n/translate.ts";
import { rememberShownError } from "../offline/front-failures.ts";
import { Button } from "./button.tsx";
import { ReportProblemContext } from "./report-problem.ts";

export type ErrorNoticeProps = { code: string; onRetry?: () => void };

// 理由のコードは翻訳した文で出し、コードの文字列は data-reason にだけ置く
export function ErrorNotice({ code, onRetry }: ErrorNoticeProps) {
  const { t } = useI18n();
  const report = useContext(ReportProblemContext);
  useEffect(() => rememberShownError({ code, key: reasonKey(code) }), [code]);
  return (
    <section className="nd-error" data-state="error" data-reason={code} role="alert">
      <p>{t(reasonKey(code))}</p>
      {onRetry === undefined ? null : <Button onClick={onRetry}>{t("common.retry")}</Button>}
      {report === null ? null : <Button onClick={report}>{t("report.open")}</Button>}
    </section>
  );
}
