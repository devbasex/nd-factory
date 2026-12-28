import { useI18n } from "../i18n/context.ts";
import { formatDateTime } from "../i18n/format.ts";
import { Button } from "./button.tsx";

export type OfflineBannerProps = {
  online: boolean;
  pending: number;
  held: number;
  lastReceivedAt?: string;
  reloadFailedAt?: string;
  // 保留の一覧を開く
  onShowHeld?: () => void;
  // 送った後にサーバーが拒んだ操作の知らせ。利用者が閉じるまで、どのページでも出す
  notices?: readonly { key: number; text: string }[];
  onDismiss?: (key: number) => void;
};

// 枠の上端の 1 本の帯。出すものが無ければ描かない
export function OfflineBanner(props: OfflineBannerProps) {
  const { online, pending, held, lastReceivedAt, reloadFailedAt, onShowHeld, notices = [], onDismiss } = props;
  const { t, locale, timeZone } = useI18n();
  const time = (iso: string) => formatDateTime(iso, { locale, timeZone });
  const lines: string[] = [];
  if (!online) {
    lines.push(t("offline.banner"));
    if (lastReceivedAt !== undefined) lines.push(t("offline.lastReceived", { time: time(lastReceivedAt) }));
  } else if (reloadFailedAt !== undefined) {
    lines.push(t("offline.reloadFailed", { time: time(reloadFailedAt) }));
  }
  if (pending > 0) lines.push(t("offline.pending", { count: pending }));
  if (held > 0) lines.push(t("offline.held", { count: held }));
  if (lines.length === 0 && notices.length === 0) return null;
  return (
    <div className="nd-banner" role="status" data-online={online}>
      {lines.map((line) => (
        <span key={line}>{line}</span>
      ))}
      {held > 0 && onShowHeld !== undefined ? <Button onClick={onShowHeld}>{t("offline.showHeld")}</Button> : null}
      {notices.map((notice) => (
        <span key={notice.key} data-notice>
          {notice.text}
          {onDismiss === undefined ? null : <Button onClick={() => onDismiss(notice.key)}>{t("common.close")}</Button>}
        </span>
      ))}
    </div>
  );
}
