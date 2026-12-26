import type { UsageStatus } from "@nd-factory/contracts/rows/saas";
import { useMemo } from "react";
import type { OneItem, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDate, formatNumber } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { type ReadSpec, useScreenRead } from "../shared/read.ts";
import { ReadBody } from "./read-body.tsx";
import { flagDescriptionKey } from "./saas-admin.ts";

// 「SaaS 管理」の項目「機能の使われ方」（docs/nd-factory/feature-usage.md の「ページに出すもの」）。読むだけで、判定は API の status のまま出す。
// 使われ方の少ない機能だけを初めから並べ、ほかの機能と日ごとの数は開いたときに見せる（Value 19）

type Usage = OneItem<"saas_feature_usage.get">;
type Feature = Usage["features"][number];

const FOLDED: readonly { status: Exclude<UsageStatus, "low">; key: MessageKey }[] = [
  { status: "recent", key: "settings.saas.usage.recent" },
  { status: "used", key: "settings.saas.usage.used" },
  { status: "not_judged", key: "settings.saas.usage.notJudged" },
];

export function UsageItem({ client, io, returnTo }: { client: RouteClient<"R26">; io: ScreenIo; returnTo: string }) {
  const spec = useMemo(
    (): ReadSpec<"R26", Usage> => ({
      reads: [{ op: "saas_feature_usage.get", item: {} }],
      offline: "unreadable",
      returnTo,
      select: (parts) => parts["saas_feature_usage.get"] as Usage,
    }),
    [returnTo],
  );
  const read = useScreenRead(spec, client, io);
  return (
    <section data-part="usage">
      <ReadBody read={read}>{(usage) => <UsageBody usage={usage} />}</ReadBody>
    </section>
  );
}

function UsageBody({ usage }: { usage: Usage }) {
  const { t } = useI18n();
  if (usage.counted_days.length === 0) return <p>{t("settings.saas.usage.notCounted")}</p>;
  const of = (status: UsageStatus) => usage.features.filter((feature) => feature.status === status);
  const low = of("low");
  return (
    <>
      <section data-usage="low">
        <h2>{t("settings.saas.usage.low", { count: low.length })}</h2>
        <p className="nd-note">{t("settings.saas.usage.lowRule", { days: usage.judged_days, below: usage.low_below })}</p>
        {low.length === 0 ? (
          <p>{t("settings.saas.usage.lowNone")}</p>
        ) : (
          <>
            <p>{t("settings.saas.usage.lowNext")}</p>
            <FeatureList features={low} usage={usage} />
          </>
        )}
      </section>
      {FOLDED.map(({ status, key }) => {
        const features = of(status);
        return features.length === 0 ? null : (
          <details key={status} data-usage={status}>
            <summary>{t(key, { count: features.length, days: usage.judged_days })}</summary>
            <FeatureList features={features} usage={usage} />
          </details>
        );
      })}
    </>
  );
}

function FeatureList({ features, usage }: { features: readonly Feature[]; usage: Usage }) {
  return (
    <ul>
      {features.map((feature) => (
        <FeatureRow key={`${feature.kind}/${feature.name}`} feature={feature} usage={usage} />
      ))}
    </ul>
  );
}

function FeatureRow({ feature, usage }: { feature: Feature; usage: Usage }) {
  const { t, locale } = useI18n();
  const description = feature.kind === "flag" ? flagDescriptionKey(feature.name) : null;
  const byDay = new Map(feature.days.map((day) => [day.day, day]));
  return (
    <li data-feature={feature.name}>
      <details>
        <summary>
          {description === null ? null : `${t(description)} `}
          <code>{feature.name}</code> <span className="nd-note">{t("settings.saas.usage.total", { days: usage.judged_days, uses: formatNumber(feature.uses, locale) })}</span>
        </summary>
        <table className="nd-ndf-table nd-saas-usage-days">
          <caption className="nd-note">{t("settings.saas.usage.table.caption")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("settings.saas.usage.table.day")}</th>
              <th scope="col">{t("settings.saas.usage.table.uses")}</th>
              <th scope="col">{t("settings.saas.usage.table.people")}</th>
            </tr>
          </thead>
          <tbody>
            {/* 数えた日だけを並べる。応答は使われた日だけを持つので、数えた日で無いものは 0 回 */}
            {usage.counted_days.map((day) => (
              <tr key={day}>
                {/* 日の区切りは UTC なので、利用者の時刻帯に直すと日がずれる */}
                <th scope="row">{formatDate(day, { locale, timeZone: "UTC" })}</th>
                <td>{formatNumber(byDay.get(day)?.uses ?? 0, locale)}</td>
                <td>{formatNumber(byDay.get(day)?.people ?? 0, locale)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </li>
  );
}
