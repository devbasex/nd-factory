import { useI18n } from "../i18n/context.ts";
import { ConfirmDialog } from "./confirm-dialog.tsx";

// 外のサイトへのリンクを押したときの確認。行き先の URL の全体を文字で出し、「開く」で新しいタブを開く。
// 手元の会話にはツールの結果として外から来た文が混ざり、見た目の文と行き先の違うリンクを置けるため、押しただけでは開かない

export type ExternalLinkDialogProps = { href: string; onClose: () => void };

export function ExternalLinkDialog({ href, onClose }: ExternalLinkDialogProps) {
  const { t } = useI18n();
  const open = () => {
    // features に noopener・noreferrer を含めると、タブを開けたときも window.open は null を返す
    // （https://developer.mozilla.org/en-US/docs/Web/API/Window/open#noopener）。
    // 戻り値ではポップアップの止めと見分けられないため見ずに閉じる。「開く」は利用者の操作の中で呼ぶので、ふつうは止められない
    window.open(href, "_blank", "noopener,noreferrer");
    onClose();
  };
  return (
    <ConfirmDialog open title={t("externalLink.title")} body={t("externalLink.body")} confirmLabel={t("externalLink.open")} onConfirm={open} onClose={onClose}>
      <p>
        <code className="nd-url">{href}</code>
      </p>
    </ConfirmDialog>
  );
}
