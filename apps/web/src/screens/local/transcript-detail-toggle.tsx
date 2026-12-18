import { useI18n } from "../../i18n/context.ts";

// 会話の見出しの「⋯」の「内部の行と思考を表示」。内部の行と本文のある思考を流れに出すかを切り替える（transcript-detail.ts が端末に覚える）
export function TranscriptDetailToggle({ detail, onChange }: { detail: boolean; onChange: (detail: boolean) => void }) {
  const { t } = useI18n();
  return (
    <label>
      <input type="checkbox" checked={detail} onChange={(event) => onChange(event.target.checked)} /> {t("local.session.showDetail")}
    </label>
  );
}
