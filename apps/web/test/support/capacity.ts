import { type Capacity, type CapacityCode, capacityFor } from "@nd-factory/contracts/capacity";
import { createI18n } from "../../src/i18n/context.ts";
import { formatAmount } from "../../src/i18n/format.ts";

// 待っても通らない上限で断る API の返事と、ページに出る今の値・上限・減らし方

const { t, locale } = createI18n("ja", "UTC", () => 0);

/** 今の値・上限・減らし方を付けて断る、アイテム 1 件の結果 */
export const refusedAtLimit = (reason: CapacityCode, now: number, limit: number) => ({ ok: false as const, status: 409, reason, capacity: capacityFor(reason, now, limit) });

/** 3 つの欄の文。欄が無ければ undefined */
export const capacityTextOf = (host: ParentNode): string | undefined => host.querySelector('[data-part="refusal-capacity"]')?.textContent ?? undefined;

/** 3 つの欄に出るはずの文 */
export function capacityWords({ now, limit, unit, reduce }: Capacity): string {
  const amountOf = (value: number) => (unit === "items" ? t("write.refused.capacity.items", { items: formatAmount(value, unit, locale) }) : formatAmount(value, unit, locale));
  return t("write.refused.capacity.amounts", { now: amountOf(now), limit: amountOf(limit) }) + t(`write.refused.capacity.reduce.${reduce}`);
}
