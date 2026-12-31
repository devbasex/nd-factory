import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Icon } from "../button.tsx";
import { BAND_KINDS, bandKindOf, entryPageOf, PANEL_KINDS } from "../panels.ts";

export type FrameHeaderProps = {
  // ヘッダーのチームの切り替え
  teams: ReactNode;
  // ヘッダーの検索・コマンド
  search: ReactNode;
  // ヘッダーの「ヘルプ」の入口。どの幅でも「承認待ち・問い合わせ」の左に置く
  help: ReactNode;
  // ヘッダーに置く「承認待ち・問い合わせ」の入口。どの幅でもここの 1 つだけにする
  waiting: ReactNode;
  // ヘッダーの人のマーク（アカウントのメニュー）。スマートフォンの幅だけで渡す（横に並べる幅ではアクティビティバーに置く）
  account?: ReactNode;
  // スマートフォンの幅で、下端の帯の「セッション」「リポジトリ」の右に並べる「新しいセッション」
  newSession: ReactNode;
};

// ヘッダー。ロゴ・チームの切り替え・検索・ヘルプと承認待ちの入口・人のマークと、スマートフォンの幅の下端の帯（「セッション」「リポジトリ」「新しいセッション」）を並べる
export function FrameHeader({ teams, search, help, waiting, account, newSession }: FrameHeaderProps) {
  const { t } = useI18n();
  const { pathname, state } = useLocation();
  // 帯から開いた中身。会話などのほかのページでは、どれでもない
  const current = pathname === routePath("R2") && entryPageOf(state) === null ? bandKindOf(state) : null;
  return (
    <header className="nd-header">
      <Link className="nd-logo" to={routePath("R2")} aria-label={t("app.name")} data-nav="home">
        <svg viewBox="0 0 512 512" aria-hidden="true">
          <rect width="512" height="512" rx="96" />
          <path d="M128 384V160l64 64v-64l64 64v-64h128v224z" />
        </svg>
        <span>{t("app.name")}</span>
      </Link>
      {teams}
      {search}
      {help}
      {waiting}
      {account}
      {/* スマートフォンだけに出す。CSS が見える範囲の下端に置き、高さの低い端末ではヘッダーの右端に並べる */}
      <div className="nd-band">
        {BAND_KINDS.map((kind) => (
          <Link key={kind} className="nd-header-item" to={routePath("R2")} state={{ showList: true, side: kind }} aria-label={t(PANEL_KINDS[kind].title)} aria-current={kind === current ? "page" : undefined} data-nav={kind === "session" ? "list" : kind}>
            <Icon>
              <path d={PANEL_KINDS[kind].sidebar.icon} />
            </Icon>
            <span>{t(PANEL_KINDS[kind].title)}</span>
          </Link>
        ))}
        {newSession}
      </div>
    </header>
  );
}
