import type { ReactNode } from "react";
import { useI18n } from "../../i18n/context.ts";

// ファイルのタブ 1 つの枠。会話のタブから離して描くので、会話のタブを閉じても残る。
// 会話の横に並べて見るので main にはせず、ほかに本文が無い間（owner）だけ、読み飛ばしの行き先と帯を持つ本文にする
export function FrameFile({ owner, banner, children }: { owner: boolean; banner: ReactNode; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <aside className="nd-panel" aria-label={t("local.panel.editor")} data-panel="editor">
      {owner ? banner : null}
      <div className="nd-panel-body" {...(owner ? { role: "main", id: "main", tabIndex: -1 } : {})}>
        {children}
      </div>
    </aside>
  );
}
