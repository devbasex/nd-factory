import { type ReactNode, useId } from "react";
import { Link } from "react-router";
import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";

// waiting_counts.get の成功の結果の item。waiting は人を待つもの（承認の依頼と問い）の数
type WaitingCountsOp = Extract<(typeof OPERATIONS)[number], { name: "waiting_counts.get" }>;
export type FrameCounts = Extract<ResultOf<WaitingCountsOp>, { ok: true }>["item"];

// 持ち主として開いているチームの、管理の画面への行き先
export type TeamLinks = { name: string; links: readonly { to: string; title: MessageKey; current: boolean }[] };

export type AppFrameProps = {
  // スマートフォンの幅で出すもの。list は左の列（一覧）も、main は画面だけを出す
  view: "list" | "main";
  // ヘッダーのチームの切り替え
  teams: ReactNode;
  // ベルの件数。読み込み中と読めないときは null で、件数を出さない
  waiting: number | null;
  // 今の画面が、ベルの開く承認待ちの一覧か
  atWaiting: boolean;
  // 左の列（セッションの一覧とアカウント欄）
  side: ReactNode;
  // 下端の帯。出す値が無ければ null
  bar: ReactNode;
  // 開いているチームの持ち主でなければ null
  teamLinks: TeamLinks | null;
  banner?: ReactNode;
  children: ReactNode;
};

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg className="nd-icon" viewBox="0 0 24 24" aria-hidden="true">
      {children}
    </svg>
  );
}

// 枠。上のヘッダー・左の列・画面・下端の帯を置く。幅ごとの並べ方は CSS だけが変える（web-routes.md の「ナビゲーション」）
export function AppFrame({ view, teams, waiting, atWaiting, side, bar, teamLinks, banner, children }: AppFrameProps) {
  const { t } = useI18n();
  const id = useId();
  const count = waiting ?? 0;
  return (
    <div className="nd-frame" data-view={view}>
      <a className="nd-skip" href="#main">
        {t("app.skipToMain")}
      </a>
      <header className="nd-header">
        <Link className="nd-header-item nd-to-list" to={routePath("R2")} state={{ showList: true }} aria-label={t("nav.list")} data-nav="list">
          <Icon>
            <path d="M4 6h16M4 12h16M4 18h16" />
          </Icon>
        </Link>
        <Link className="nd-logo" to={routePath("R2")} aria-label={t("app.name")} data-nav="home">
          <svg viewBox="0 0 512 512" aria-hidden="true">
            <rect width="512" height="512" rx="96" />
            <path d="M128 384V160l64 64v-64l64 64v-64h128v224z" />
          </svg>
          <span>{t("app.name")}</span>
        </Link>
        {teams}
        {/* 中身は検索・コマンドの課題（#622）が作る */}
        <button type="button" className="nd-header-item nd-find" disabled aria-label={t("nav.searchSoon")} data-nav="search">
          <Icon>
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-4-4" />
          </Icon>
          <span>{t("nav.searchSoon")}</span>
        </button>
        {/* 一覧の中身は通知の課題（#631）が作る。それまでは承認待ちの一覧を開く */}
        <Link
          className="nd-header-item nd-bell"
          to={routePath("R16")}
          aria-current={atWaiting ? "page" : undefined}
          aria-describedby={count > 0 ? id : undefined}
          data-nav="approvals"
        >
          <Icon>
            <path d="M6 9a6 6 0 1 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 0 0 4 0" />
          </Icon>
          <span className="nd-visually-hidden">{t("nav.waitingList")}</span>
          {count > 0 ? (
            <>
              <span data-count aria-hidden="true" className="nd-count">
                {count > 99 ? "99+" : count}
              </span>
              <span id={id} aria-hidden="true" className="nd-visually-hidden">
                {t("nav.waiting", { count })}
              </span>
            </>
          ) : null}
        </Link>
      </header>
      <div className="nd-side">{side}</div>
      <div className="nd-body">
        {banner}
        {teamLinks === null ? null : (
          <nav className="nd-team-links" aria-label={t("nav.team", { name: teamLinks.name })}>
            <ul>
              {teamLinks.links.map((link) => (
                <li key={link.to}>
                  <Link to={link.to} aria-current={link.current ? "page" : undefined}>
                    {t(link.title)}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <main id="main" tabIndex={-1}>
          {children}
        </main>
      </div>
      {bar === null ? null : <footer className="nd-bar">{bar}</footer>}
    </div>
  );
}
