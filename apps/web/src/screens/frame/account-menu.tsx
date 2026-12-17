import type { ReactNode } from "react";
import { generatePath, Link, useLocation } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Menu } from "../../ui/menu.tsx";
import { AttentionCount } from "../settings/settings-frame.tsx";

export type AccountMenuProps = {
  // 表示の名前。決めていないか読めなければ null
  name: string | null;
  teams: readonly { team_id: string; name: string }[] | null;
  // 設定の要対応の件数（web-screens.md の「設定」）
  attention: number;
  // サインアウトの操作。見本のデータでは null
  signout: ReactNode;
  // 置き場所。横に並べる幅では左ペインの下（名前の欄）、スマートフォンの幅ではヘッダー（マークだけ）に置く
  place?: "side" | "header";
};

// アカウント欄。設定・マシン・ndf設定・所属チーム・サインアウトを開く。設定の要対応の件数を、欄か印と「設定」に出す
export function AccountMenu({ name, teams, attention, signout, place = "side" }: AccountMenuProps) {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const me = routePath("R14");
  const machines = routePath("R19");
  const ndf = routePath("R23");
  const count = <AttentionCount count={attention} at="settings" />;
  const here = (to: string) => (pathname === to ? "page" : undefined);
  // ヘッダーでは人のマークと件数だけを見せ、名前は読み上げにだけ渡す
  const label =
    place === "header" ? (
      <>
        <svg className="nd-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8M4 20a8 8 0 0 1 16 0" />
        </svg>
        <span className="nd-visually-hidden">{name ?? t("frame.account.title")}</span>
        {count}
      </>
    ) : (
      <span className="nd-menu-text">
        {name ?? t("frame.account.title")}
        {teams === null ? null : <small className="nd-note">{t("frame.account.teamCount", { count: teams.length })}</small>}
        {count}
      </span>
    );
  return (
    <Menu className="nd-account" nav={place === "header" ? "account" : undefined} label={label}>
      {(close) => (
        <>
          <ul>
            <li>
              <Link to={me} aria-current={here(me)} onClick={close}>
                {t("frame.account.settings")}
                {count}
              </Link>
            </li>
            <li>
              <Link to={machines} aria-current={here(machines)} onClick={close}>
                {t("frame.account.machines")}
              </Link>
            </li>
            <li>
              <Link to={ndf} aria-current={here(ndf)} onClick={close}>
                {t("frame.account.ndf")}
              </Link>
            </li>
          </ul>
          {teams === null || teams.length === 0 ? null : (
            <>
              <p className="nd-note">{t("frame.account.teams")}</p>
              <ul>
                {teams.map((team) => {
                  const to = generatePath(routePath("R9"), { teamId: team.team_id });
                  return (
                    <li key={team.team_id}>
                      <Link to={to} aria-current={here(to)} onClick={close}>
                        {team.name}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {signout}
        </>
      )}
    </Menu>
  );
}
