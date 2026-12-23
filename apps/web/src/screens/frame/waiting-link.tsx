import { useId } from "react";
import { Link, useLocation } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Icon } from "../../ui/button.tsx";
import { PANEL_KINDS } from "../../ui/panels.ts";
import { badgeCount, type BellItem, waitingPath } from "./bell-items.ts";

// 「承認待ち・問い合わせ」を開く、いつも見える入口。待つ件数を添える。どの幅でもヘッダーに 1 つ置く。
// 640 px 以上では、アクティビティバーのアイコンも同じ件数を出し、同じ一覧をサイドバーに出す。
// 印はベルにし、読み上げの名前は「承認待ち・問い合わせ」のままにする（#994）
export function WaitingLink({ items }: { items: readonly BellItem[] | null }) {
  const { t } = useI18n();
  const described = useId();
  const current = useLocation().pathname === routePath("R16");
  const count = badgeCount(items);
  return (
    <Link
      className="nd-header-item"
      to={waitingPath()}
      title={t("nav.waitingList")}
      aria-describedby={described}
      aria-current={current ? "page" : undefined}
      data-nav="waiting"
    >
      <Icon>
        <path d={PANEL_KINDS.approvals.sidebar.icon} />
      </Icon>
      <span className="nd-waiting-name">{t("nav.waitingList")}</span>
      {count === null ? null : (
        <span data-count aria-hidden="true" className="nd-count">
          {count}
        </span>
      )}
      <span id={described} hidden>
        {items === null ? t("frame.bell.unread") : t("frame.bell.waiting", { count: items.length })}
      </span>
    </Link>
  );
}
