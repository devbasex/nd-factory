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
};

// 左下のアカウント欄。設定・マシン・ndf設定・所属チーム・サインアウトを開く。設定の要対応の件数を、欄と「設定」に出す
export function AccountMenu({ name, teams, attention, signout }: AccountMenuProps) {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const me = routePath("R14");
  const machines = routePath("R19");
  const ndf = routePath("R23");
  const count = <AttentionCount count={attention} at="settings" />;
  const here = (to: string) => (pathname === to ? "page" : undefined);
  return (
    <Menu
      className="nd-account"
      label={
        <span className="nd-menu-text">
          {name ?? t("frame.account.title")}
          {teams === null ? null : <small className="nd-note">{t("frame.account.teamCount", { count: teams.length })}</small>}
          {count}
        </span>
      }
    >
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
