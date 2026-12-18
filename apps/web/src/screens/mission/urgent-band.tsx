import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import type { BellItem } from "../frame/bell-items.ts";

/**
 * 急ぎの判断の帯。ヘッダーの下に 1 行だけ、ミッションモードのどの画面でも出す。急ぎが 2 件以上あれば、待ち始めの古いものと「ほか N 件」を出す。
 * 消すボタンは置かない。答えるか期限が切れると、元の値から外れて自分で消える
 */
export function UrgentBand({ items }: { items: readonly BellItem[] }) {
  const { t } = useI18n();
  const [first] = items;
  if (first === undefined) return null;
  return (
    <div className="nd-urgent-band" role="status" data-part="urgent-band">
      <Link to={first.to}>{t("screens.mission.band", { title: first.title ?? t(`screens.approvals.titles.${first.kind}`) })}</Link>
      {items.length > 1 ? <span className="nd-note">{t("screens.mission.bandMore", { count: items.length - 1 })}</span> : null}
    </div>
  );
}
