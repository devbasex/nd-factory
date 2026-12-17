import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Menu } from "../../ui/menu.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import type { BellItem, BellKind } from "./bell-items.ts";

// ヘッダーのベル。自分の対応を待つものの件数を添え、押すと一覧を開く（docs/nd-factory/detail/web-routes.md の「ベルの一覧」）

/** 種類の文言と色。「承認待ち・問い合わせ」の画面も使う */
export const KIND_KEYS = {
  approval: "frame.bell.kinds.approval",
  question: "frame.bell.kinds.question",
  permission: "frame.bell.kinds.permission",
  browser: "frame.bell.kinds.browser",
  failure: "frame.bell.kinds.failure",
  interrupted: "frame.bell.kinds.interrupted",
  login: "frame.bell.kinds.login",
} as const satisfies Record<BellKind, string>;

export const KIND_TONES = { approval: "waiting", question: "waiting", permission: "waiting", browser: "waiting", failure: "failed", interrupted: "stopped", login: "failed" } as const satisfies Record<BellKind, string>;

export type BellProps = {
  // 並べるもの。読めていなければ null
  items: readonly BellItem[] | null;
  // 開いて描き始めるか（?open=notices で開いたとき）
  open?: boolean;
};

export function Bell({ items, open = false }: BellProps) {
  const { t } = useI18n();
  const count = items?.length ?? 0;
  // 名前は数で変えず、数は説明として読み上げる。読めていない間は 0 と言わず、そう読み上げる
  const description = items === null ? t("frame.bell.unread") : count === 0 ? undefined : t("frame.bell.waiting", { count });
  return (
    <Menu
      className="nd-bell"
      nav="notices"
      description={description}
      defaultOpen={open}
      label={
        <>
          <svg className="nd-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 9a6 6 0 1 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 0 0 4 0" />
          </svg>
          {/* 名前は見える数を含めない（数は説明で読み上げる） */}
          <span className="nd-visually-hidden">{t("frame.bell.name")}</span>
          {count > 0 ? (
            <span data-count aria-hidden="true" className="nd-count">
              {count > 99 ? "99+" : count}
            </span>
          ) : null}
        </>
      }
    >
      {(close) => (
        <>
          <h2 className="nd-bell-title">{t("frame.bell.title")}</h2>
          {items === null ? (
            <p className="nd-note" data-bell="unread">
              {t("frame.bell.unreadList")}
            </p>
          ) : items.length === 0 ? (
            <p className="nd-note" data-bell="empty">
              {t("frame.bell.empty")}
            </p>
          ) : (
            <ul aria-label={t("frame.bell.title")}>
              {items.map((item) => (
                <li key={item.key}>
                  <Link to={item.to} data-bell-item={item.kind} onClick={close}>
                    <span className="nd-bell-item">
                      <StatusBadge tone={KIND_TONES[item.kind]} labelKey={KIND_KEYS[item.kind]} />
                      {item.title === null ? null : <b>{item.title}</b>}
                      <small>{item.session === null ? item.machine : t("frame.bell.where", { session: item.session, machine: item.machine })}</small>
                    </span>
                    {item.since === null ? null : (
                      <small className="nd-note">
                        <TimeText iso={item.since} mode="relative" />
                      </small>
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {/* 材料を読んで答えるのは「承認待ち・問い合わせ」の画面で行う */}
          <div className="nd-menu-foot">
            <Link to={routePath("R16")} data-nav="approvals" onClick={close}>
              {t("nav.waitingList")}
            </Link>
          </div>
        </>
      )}
    </Menu>
  );
}
