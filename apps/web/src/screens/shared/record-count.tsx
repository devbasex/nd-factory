import { useI18n } from "../../i18n/context.ts";
import { formatNumber } from "../../i18n/format.ts";

/** 監査ログの、件数にまとめた記録の件数（docs/nd-factory/detail/audit-records.md の「件数にまとめた行」）。件数の無い記録には何も出さない */
export function RecordCount({ count }: { count: number | undefined }) {
  const { t, locale } = useI18n();
  return count === undefined ? null : (
    <span className="nd-note" data-part="record-count">
      {t("screens.audit.items.count", { count, n: formatNumber(count, locale) })}
    </span>
  );
}
