import { useI18n } from "../i18n/context.ts";
import { routePath } from "../routes/route-table.ts";
import { EmptyState } from "../ui/empty-state.tsx";
import { TopBar } from "../ui/top-bar.tsx";

// つながっていないと開けない設定の、設定のパネルの中身。ほかの設定と同じ見出しを置き、何のページかを読み上げでも分かるようにする
export function SettingsOffline() {
  const { t } = useI18n();
  return (
    <>
      <TopBar title={t("settings.title")} />
      <EmptyState kind="offlineNotCached" nextTo={routePath("R2")} />
    </>
  );
}

// 設定のパネルを URL から直に開き、会話のペインに開いているチャットのタブも前に開いた中身も無いときのページのタブ。そのタブを選ぶと、最初のページ（最後に開いた会話）へ移る
export function NoConversation() {
  const { t } = useI18n();
  return (
    <>
      <TopBar title={t("routes.home.title")} />
      <p className="nd-note" data-guide="choose">
        {t("screens.home.choose")}
      </p>
    </>
  );
}
