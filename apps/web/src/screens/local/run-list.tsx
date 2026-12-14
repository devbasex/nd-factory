import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { MoneyText } from "../../ui/money-text.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";

// マシンの ndf run で流している Issue の一覧。読むだけで、ndf run を操作する手段は置かない

export type RunRow = ListRow<"local_runs.list">;

/** Issue の状態の文言 */
export const RUN_STATE_KEYS = {
  running: "local.runs.running",
  stopped: "local.runs.stopped",
  done: "local.runs.done",
} as const satisfies Record<RunRow["state"], MessageKey>;

export function RunList({ runs }: { runs: readonly RunRow[] }) {
  const { t } = useI18n();
  if (runs.length === 0) return null;
  return (
    <div data-part="local-runs">
      <h4>{t("local.runs.title")}</h4>
      <ul className="nd-local-rows">
        {runs.map((run, index) => (
          // 同じ名前のリポジトリが 2 つあり得るので、並びの番号も鍵に入れる
          <li key={`${run.repo}#${run.issue}/${index}`} className="nd-local-row" data-run={run.issue}>
            <p className="nd-local-meta">
              <strong>
                {run.repo} #{run.issue}
              </strong>
              <StatusBadge tone={run.state} labelKey={RUN_STATE_KEYS[run.state]} />
              {run.step === null ? null : <span>{t(run.state === "stopped" ? "local.runs.stoppedStep" : "local.runs.step", { step: run.step })}</span>}
              <span>{run.pr === null ? t("local.runs.noPr") : t("local.runs.pr", { pr: String(run.pr) })}</span>
              <span>
                {t("local.runs.cost")} <MoneyText amount={run.usd} currency="USD" />
              </span>
              <span className="nd-note">
                {t("local.runs.updated")} <TimeText iso={run.updated_at} mode="relative" />
              </span>
            </p>
            {run.reason === null ? null : <p className="nd-run-reason">{t("local.runs.reason", { reason: run.reason })}</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}
