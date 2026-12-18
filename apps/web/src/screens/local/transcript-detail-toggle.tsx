import { useI18n } from "../../i18n/context.ts";
import { Menu } from "../../ui/menu.tsx";

// 会話の見出しの「表示」。内部の行と本文のある思考を流れに出すかを切り替える（transcript-detail.ts が端末に覚える）
export function TranscriptDetailToggle({ detail, onChange }: { detail: boolean; onChange: (detail: boolean) => void }) {
  const { t } = useI18n();
  return (
    <Menu label={t("local.session.view")}>
      {() => (
        <label>
          <input type="checkbox" checked={detail} onChange={(event) => onChange(event.target.checked)} /> {t("local.session.showDetail")}
        </label>
      )}
    </Menu>
  );
}
