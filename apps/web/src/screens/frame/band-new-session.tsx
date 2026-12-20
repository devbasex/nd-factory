import { useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Icon } from "../../ui/button.tsx";
import { NewSessionDialog, type NewSessionDialogProps } from "../local/new-session-dialog.tsx";

// スマートフォンの下端の帯で「セッションの一覧」の右に並べる「新しいセッション」。会話から一覧へ移らずに始める（fewer-actions.md の「スマートフォンの下端の帯」）。
// 枠（AppFrame）が一覧へ戻るボタンと同じときだけ置き、並べ方は CSS が幅ごとに変える
export function BandNewSession(props: Pick<NewSessionDialogProps, "feed" | "teamId" | "owned">) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const name = t("local.list.new.action");
  return (
    <>
      <button type="button" className="nd-header-item nd-to-new" aria-label={name} aria-haspopup="dialog" onClick={() => setOpen(true)} data-nav="new-session">
        <Icon>
          <path d="M12 5v14M5 12h14" />
        </Icon>
        <span data-label="long">{name}</span>
      </button>
      <NewSessionDialog open={open} onClose={() => setOpen(false)} {...props} />
    </>
  );
}
