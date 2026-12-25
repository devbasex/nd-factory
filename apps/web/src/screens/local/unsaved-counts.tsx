import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";

/** 保存していない変更の数。数えられなかったときは、そのことを出す */
export function UnsavedCounts({ unsaved }: { unsaved: NonNullable<ListRow<"session_containers.list">["unsaved"]> }) {
  const { t } = useI18n();
  if (unsaved.unknown) return <>{t("local.control.unsaved.unknown")}</>;
  return <>{t("local.control.unsaved.counts", { changes: String(unsaved.changes), commits: String(unsaved.commits), stashes: String(unsaved.stashes) })}</>;
}
