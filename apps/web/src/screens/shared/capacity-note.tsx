import type { Capacity } from "@nd-factory/contracts/capacity";
import { useI18n } from "../../i18n/context.ts";
import { formatAmount } from "../../i18n/format.ts";

/** 待っても通らない上限で断られたときの、今の値・上限・減らし方。理由の文は呼ぶ側が出す */
export function CapacityNote({ capacity: { now, limit, unit, reduce } }: { capacity: Capacity }) {
  const { t, locale } = useI18n();
  const amountOf = (value: number) => (unit === "items" ? t("write.refused.capacity.items", { items: formatAmount(value, unit, locale) }) : formatAmount(value, unit, locale));
  return (
    <div data-part="refusal-capacity">
      <p>{t("write.refused.capacity.amounts", { now: amountOf(now), limit: amountOf(limit) })}</p>
      <p>{t(`write.refused.capacity.reduce.${reduce}`)}</p>
    </div>
  );
}
