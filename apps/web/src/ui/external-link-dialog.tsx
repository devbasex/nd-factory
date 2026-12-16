import { allowableHostOf } from "@nd-factory/contracts/allowed-domain";
import { useState } from "react";
import { useI18n } from "../i18n/context.ts";
import { ConfirmDialog } from "./confirm-dialog.tsx";

// 外のサイトへのリンクを押したときの確認。行き先の URL の全体を文字で出し、「開く」で新しいタブを開く。
// 手元の会話にはツールの結果として外から来た文が混ざり、見た目の文と行き先の違うリンクを置けるため、押しただけでは開かない

export type ExternalLinkDialogProps = {
  href: string;
  // 行き先のドメインを、許可されたドメインに登録する。null ならチェックを出さない
  onAllow: ((domain: string) => void) | null;
  onClose: () => void;
};

/** 新しいタブで開く。利用者の操作の中で呼ぶので、ふつうはポップアップの止めに掛からない */
export function openExternal(href: string): void {
  // features に noopener・noreferrer を含めると、タブを開けたときも window.open は null を返す
  // （https://developer.mozilla.org/en-US/docs/Web/API/Window/open#noopener）。
  // 戻り値ではポップアップの止めと見分けられないため見ない
  window.open(href, "_blank", "noopener,noreferrer");
}

export function ExternalLinkDialog({ href, onAllow, onClose }: ExternalLinkDialogProps) {
  const { t } = useI18n();
  const [always, setAlways] = useState(false);
  // 登録できない URL（IP アドレス・ポートつきなど）は null
  const domain = allowableHostOf(href);
  const open = () => {
    // 登録の結果は待たない。待つとタブを開く操作がポップアップの止めに掛かり、失敗したときに開けなくなる
    if (always && domain !== null) onAllow?.(domain);
    openExternal(href);
    onClose();
  };
  return (
    <ConfirmDialog open title={t("externalLink.title")} body={t("externalLink.body")} confirmLabel={t("externalLink.open")} onConfirm={open} onClose={onClose}>
      <p>
        <code className="nd-url">{href}</code>
      </p>
      {domain === null || onAllow === null ? null : (
        <label className="nd-choice">
          <input type="checkbox" checked={always} onChange={(event) => setAlways(event.target.checked)} />
          <span>{t("externalLink.always", { domain })}</span>
        </label>
      )}
    </ConfirmDialog>
  );
}
