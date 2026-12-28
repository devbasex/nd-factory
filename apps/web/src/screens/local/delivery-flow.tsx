import type { DeliveryFlow } from "@nd-factory/contracts/rows/local";
import { useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { formatDate, formatDuration } from "../../i18n/format.ts";

// 進捗のパネルの「開発の流れ」のカード（docs/nd-factory/detail/delivery-flow.md。#1834）。値は nd ランタイムが NDF の集計から取ったもので、ここでは計算しない

type Measured = Extract<DeliveryFlow, { kind: "measured" }>;

const DAY_MS = 86_400_000;
/** ISO 8601 の週（`2026-W52`）の月曜日。1 月 4 日を含む週が第 1 週 */
function mondayOf(week: string): string {
  const [year = 0, number = 1] = week.split("-W").map(Number);
  const fourth = Date.UTC(year, 0, 4);
  const sinceMonday = (new Date(fourth).getUTCDay() + 6) % 7;
  return new Date(fourth + ((number - 1) * 7 - sinceMonday) * DAY_MS).toISOString();
}

/** 2 つの指標。片方だけを出す道は持たない */
function FlowPair({ flow, dayOf }: { flow: Measured; dayOf: (week: string) => string }) {
  const { t, locale } = useI18n();
  const timeOf = (seconds: number): string => formatDuration(seconds * 1000, { locale });
  const countOf = (count: number): string => t("local.queue.flow.count", { count });
  const changeOf = (change: number, textOf: (size: number) => string): string => {
    const from = dayOf(flow.compared_with);
    if (change === 0) return t("local.queue.flow.same", { from });
    return t(change > 0 ? "local.queue.flow.more" : "local.queue.flow.less", { from, value: textOf(Math.abs(change)) });
  };
  return (
    <>
      <dl className="nd-flow-pair">
        <div data-part="flow-pr-to-merge">
          <dt>{t("local.queue.flow.prToMerge")}</dt>
          <dd>
            <strong>{timeOf(flow.pr_to_merge_seconds)}</strong> <span className="nd-note">{changeOf(flow.pr_to_merge_change, timeOf)}</span>
          </dd>
        </div>
        <div data-part="flow-reverted">
          <dt>{t("local.queue.flow.reverted")}</dt>
          <dd>
            <strong>{countOf(flow.reverted)}</strong> <span className="nd-note">{changeOf(flow.reverted_change, countOf)}</span>
          </dd>
        </div>
      </dl>
      {flow.grown === null ? null : <p data-part="flow-grown">{t(`local.queue.flow.grown.${flow.grown.wait}`, { value: timeOf(flow.grown.seconds) })}</p>}
    </>
  );
}

/** 閉じて始まる。悪くなった週だけ、閉じたままでも見出しで分かる。flows が無ければ、集計をまだ受けていない */
export function DeliveryFlowCard({ flows = [] }: { flows?: readonly DeliveryFlow[] | undefined }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const label = t("local.queue.flow.card");
  // 週は UTC で区切るので、日付も UTC で出す
  const dayOf = (week: string): string => formatDate(mondayOf(week), { locale, timeZone: "UTC" });
  const weekOf = (flow: DeliveryFlow): string | null => {
    if (flow.week === null) return null;
    const from = dayOf(flow.week);
    return flow.kind === "measured" ? t("local.queue.flow.week", { from, merged: flow.merged }) : t("local.queue.flow.weekOnly", { from });
  };
  return (
    <section className="nd-queue-card" data-card="flow" data-later="" aria-label={label}>
      <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>
          <span data-part="card-name">{label}</span>
          {flows.some((flow) => flow.kind === "measured" && flow.worse) ? <span data-part="flow-worse">{t("local.queue.flow.worse")}</span> : null}
        </summary>
        {flows.length === 0 ? (
          <p className="nd-note" data-part="flow-waiting">
            {t("local.queue.flow.waiting")}
          </p>
        ) : (
          flows.map((flow) => (
            <div key={flow.repo} className="nd-flow" data-flow={flow.repo}>
              <p>
                <strong>{flow.repo}</strong> <span className="nd-note">{weekOf(flow)}</span>
              </p>
              {flow.kind === "measured" ? (
                <FlowPair flow={flow} dayOf={dayOf} />
              ) : (
                <p className="nd-note" data-part="flow-not-shown">
                  {t(`local.queue.flow.notShown.${flow.reason}`)}
                </p>
              )}
            </div>
          ))
        )}
      </details>
    </section>
  );
}
