import type { ReactNode } from "react";
import { generatePath, Link, useLocation } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Icon } from "../../ui/button.tsx";
import { Menu } from "../../ui/menu.tsx";
import { AttentionCount } from "../settings/settings-frame.tsx";

export type AccountMenuProps = {
  // 表示の名前。決めていないか読めなければ null
  name: string | null;
  teams: readonly { team_id: string; name: string }[] | null;
  // 見られるプロジェクト。チームの下に並べ、押すとそのプロジェクトの設定を開く。読めていなければ null
  projects?: readonly { project_id: string; team_id: string; name: string }[] | null;
  // 設定の要対応の件数（web-screens.md の「設定」）
  attention: number;
  // サインアウトの操作。見本のデータでは null
  signout: ReactNode;
  // 置き場所。横に並べる幅では左ペインの下（名前の欄）、スマートフォンの幅ではヘッダー（マークだけ）に置く
  place?: "side" | "header";
};

// チームの「プロジェクト」の項目で、1 つのプロジェクトの設定を開く URL（team.tsx の項目の値と同じ）
const projectPath = (teamId: string, projectId: string): string => `${generatePath(routePath("R9"), { teamId })}?${new URLSearchParams({ item: "projects", project: projectId })}`;

// アカウント欄。設定・マシン・ndf設定・所属チームとそのプロジェクト・サインアウトを開く。設定の要対応の件数を、欄か印と「設定」に出す。
// プロジェクトの設定はよく使うので、チームの下に並べ、欄を開いて押す 2 回で開けるようにする（web-routes.md の「ナビゲーション」）
export function AccountMenu({ name, teams, projects = null, attention, signout, place = "side" }: AccountMenuProps) {
  const { t } = useI18n();
  const { pathname, search } = useLocation();
  const me = routePath("R14");
  const machines = routePath("R19");
  const ndf = routePath("R23");
  const count = <AttentionCount count={attention} at="settings" />;
  const here = (to: string) => (pathname === to ? "page" : undefined);
  // ヘッダーでは人のマークと件数だけを見せ、名前は読み上げにだけ渡す
  const label =
    place === "header" ? (
      <>
        <Icon>
          <path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8M4 20a8 8 0 0 1 16 0" />
        </Icon>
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
                  const owned = (projects ?? []).filter((project) => project.team_id === team.team_id);
                  return (
                    <li key={team.team_id}>
                      <Link to={to} aria-current={here(to)} onClick={close}>
                        {team.name}
                      </Link>
                      {owned.length === 0 ? null : (
                        <ul className="nd-account-projects" aria-label={t("frame.account.projectsOf", { team: team.name })}>
                          {owned.map((project) => {
                            const target = projectPath(team.team_id, project.project_id);
                            return (
                              <li key={project.project_id}>
                                <Link to={target} aria-current={`${pathname}${search}` === target ? "page" : undefined} onClick={close} data-project={project.project_id}>
                                  {project.name}
                                </Link>
                              </li>
                            );
                          })}
                        </ul>
                      )}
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
