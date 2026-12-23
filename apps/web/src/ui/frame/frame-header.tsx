import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Icon } from "../button.tsx";

export type FrameHeaderProps = {
  // ヘッダーのチームの切り替え
  teams: ReactNode;
  // ヘッダーの検索・コマンド
  search: ReactNode;
  // ヘッダーに置く「承認待ち・問い合わせ」の入口。どの幅でもここの 1 つだけにする
  waiting: ReactNode;
  // ヘッダーのアカウント欄。スマートフォンの幅だけで渡す（横に並べる幅では左ペインの下に置く）
  account?: ReactNode;
  // スマートフォンの幅で、一覧へ戻るボタンの右に並べる「新しいセッション」。一覧へ戻るボタンを置くときだけ出す
  newSession: ReactNode;
};

// ヘッダー。ロゴ・チームの切り替え・検索・承認待ちの入口・アカウント欄と、一覧の外では一覧へ戻るリンクと「新しいセッション」を並べる
export function FrameHeader({ teams, search, waiting, account, newSession }: FrameHeaderProps) {
  const { t } = useI18n();
  const onList = useLocation().pathname === routePath("R2");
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
      {waiting}
      {account}
      {/* スマートフォンだけに出す。CSS が見える範囲の下端に置き、高さの低い端末ではヘッダーの右端に並べる */}
      {onList ? null : (
        <>
          <Link className="nd-header-item nd-to-list" to={routePath("R2")} state={{ showList: true }} aria-label={t("nav.list")} data-nav="list">
          <Icon>
            <path d="M4 6h16M4 12h16M4 18h16" />
          </Icon>
          <span data-label="long">{t("nav.list")}</span>
          {/* 会話では、モデルとコンテキストの行と同じ 1 行に並べるので短くする */}
          <span data-label="short">{t("nav.listShort")}</span>
        </Link>
        {newSession}
        </>
      )}
    </header>
  );
}
