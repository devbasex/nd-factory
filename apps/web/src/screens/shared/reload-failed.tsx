import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";

// 読み直しに失敗して前の表示を残すときに、上に出す知らせ（screens.md の「読み直しに失敗しても前の表示を残し」）
export function ReloadFailedNotice({ at }: { at: number }) {
  const { t, locale, timeZone } = useI18n();
  return (
    <p className="nd-note" role="status">
      {t("offline.reloadFailed", { time: formatDateTime(new Date(at).toISOString(), { locale, timeZone }) })}
    </p>
  );
}
