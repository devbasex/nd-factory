import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import type { ScreenReadView } from "../shared/read.ts";

// テーマの一覧とテーマのページが共に出す知らせ

/** 読めていないときの表示 */
export function Unread({ read }: { read: ScreenReadView<unknown> }) {
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code={read.reason ?? "unavailable"} onRetry={read.reload} />;
  return <EmptyState kind={read.kind === "offline" ? "offlineNotCached" : "notFound"} nextTo={routePath("R2")} />;
}

/** 登録した後に GitHub で private でなくなったときの警告（I38） */
export function Exposed({ set }: { set: { readonly repository: string; readonly private: boolean } }) {
  const { t } = useI18n();
  if (set.private) return null;
  return (
    <section className="nd-error" role="alert" data-part="exposed">
      <p>{t("screens.work.exposed", { repository: set.repository })}</p>
      <a href={`https://github.com/${set.repository}/settings`} target="_blank" rel="noopener noreferrer">
        {t("screens.work.exposedOpen")}
      </a>
    </section>
  );
}
