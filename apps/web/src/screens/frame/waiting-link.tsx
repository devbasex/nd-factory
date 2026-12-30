import { useContext, useId } from "react";
import { Link, useLocation } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Icon } from "../../ui/button.tsx";
import { PANEL_KINDS } from "../../ui/panels.ts";
import { badgeCount, type BellItem, countedItems, waitingPath } from "./bell-items.ts";
import { PanelDockContext, showSideKind } from "./panel-dock.ts";
import type { SidePane } from "./side-pane.ts";

export type WaitingLinkProps = {
  items: readonly BellItem[] | null;
  // サイドバー。横に並べない幅では null
  side: Pick<SidePane, "show"> | null;
};

// 「承認待ち・問い合わせ」を開く、いつも見える入口。待つ件数を添える。どの幅でもヘッダーに 1 つ置く。
// 640 px 以上では、押すとサイドバーを承認待ちの一覧に替える。URL は変えず、もう一度押しても畳まない（畳むのはアクティビティバーのアイコンと Ctrl B）。
// 640 px 未満では、一覧のページ（R16）へ移る。印はベルにし、読み上げの名前は「承認待ち・問い合わせ」のままにする（#994）
export function WaitingLink({ items: listed, side }: WaitingLinkProps) {
  const items = countedItems(listed);
  const { t } = useI18n();
  const dock = useContext(PanelDockContext);
  const described = useId();
  const current = useLocation().pathname === routePath("R16");
  const count = badgeCount(items);
  const shared = { className: "nd-header-item", title: t("nav.waitingList"), "aria-describedby": described, "data-nav": "waiting" };
  const content = (
    <>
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
    </>
  );
  return side === null ? (
    <Link {...shared} to={waitingPath()} aria-current={current ? "page" : undefined}>
      {content}
    </Link>
  ) : (
    <button {...shared} type="button" onClick={() => showSideKind(dock, side, "approvals")}>
      {content}
    </button>
  );
}
