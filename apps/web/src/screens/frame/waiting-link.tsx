import { useId } from "react";
import { Link, useLocation } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { type BellItem, waitingPath } from "./bell-items.ts";

// 「承認待ち・問い合わせ」を開く、いつも見える入口。待つ件数を添える。横に並べる幅では左ペインの上、スマートフォンではヘッダーに置き、
// どの幅でも 1 つだけにする。印はベルにし、読み上げの名前は「承認待ち・問い合わせ」のままにする（#994）
export function WaitingLink({ items, place }: { items: readonly BellItem[] | null; place: "side" | "header" }) {
  const { t } = useI18n();
  const described = useId();
  const current = useLocation().pathname === routePath("R16");
  const count = items?.length ?? 0;
  return (
    <Link
      className={place === "header" ? "nd-header-item nd-waiting-link" : "nd-waiting-link"}
      to={waitingPath()}
      title={t("nav.waitingList")}
      aria-describedby={described}
      aria-current={current ? "page" : undefined}
      data-nav="waiting"
    >
      <svg className="nd-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6 9a6 6 0 1 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 0 0 4 0" />
      </svg>
      <span className="nd-waiting-name">{t("nav.waitingList")}</span>
      {count > 0 ? (
        <span data-count aria-hidden="true" className="nd-count">
          {count > 99 ? "99+" : count}
        </span>
      ) : null}
      <span id={described} hidden>
        {items === null ? t("frame.bell.unread") : t("frame.bell.waiting", { count })}
      </span>
    </Link>
  );
}
