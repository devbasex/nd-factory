import { useState } from "react";
import { useI18n } from "../i18n/context.ts";
import { ConfirmDialog } from "./confirm-dialog.tsx";

// 外のサイトへのリンクを押したときの確認。行き先の URL の全体を文字で出し、「開く」で新しいタブを開く。
// 手元の会話にはツールの結果として外から来た文が混ざり、見た目の文と行き先の違うリンクを置けるため、押しただけでは開かない

export type ExternalLinkDialogProps = { href: string; onClose: () => void };

export function ExternalLinkDialog({ href, onClose }: ExternalLinkDialogProps) {
  const { t } = useI18n();
  const [blocked, setBlocked] = useState(false);
  const open = () => {
    const opened = window.open(href, "_blank", "noopener,noreferrer");
    // 開けなかったときは閉じず、URL を選んで写せる文字として出したままにする
    if (opened === null) {
      setBlocked(true);
      return;
    }
    onClose();
  };
  return (
    <ConfirmDialog open title={t("externalLink.title")} body={t("externalLink.body")} confirmLabel={t("externalLink.open")} onConfirm={open} onClose={onClose}>
      <p>
        <code className="nd-url">{href}</code>
      </p>
      {blocked ? (
        <p role="alert" className="nd-error">
          {t("externalLink.blocked")}
        </p>
      ) : null}
    </ConfirmDialog>
  );
}
