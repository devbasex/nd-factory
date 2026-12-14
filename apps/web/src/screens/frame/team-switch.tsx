import type { ReactNode } from "react";
import { generatePath, Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Menu } from "../../ui/menu.tsx";
import type { TeamChoice } from "../local/session-list.ts";

export type TeamSwitchProps = {
  // 席のあるチームだけ。読めていなければ null
  teams: readonly TeamChoice[] | null;
  // 選んでいるチーム。null は「すべてのチーム」
  selected: string | null;
  onSelect: (teamId: string | null) => void;
  // 持ち主のチーム。プロジェクトを作れる
  owned: readonly { team_id: string; name: string }[];
  createTeam: ReactNode;
};

// ヘッダーのチームの切り替え。選んだチームで、枠のセッションの一覧を絞る（web-routes.md の「ナビゲーション」）
export function TeamSwitch({ teams, selected, onSelect, owned, createTeam }: TeamSwitchProps) {
  const { t } = useI18n();
  const name = teams?.find((team) => team.teamId === selected)?.name ?? t("frame.teams.all");
  const choice = (teamId: string | null, label: string, attention: number, close: () => void) => (
    <li key={teamId ?? ""}>
      <button
        type="button"
        data-team={teamId ?? "all"}
        aria-pressed={teamId === selected}
        onClick={() => {
          onSelect(teamId);
          close();
        }}
      >
        <span>{label}</span>
        {attention === 0 ? null : <span className="nd-note">{t("frame.teams.attention", { count: attention })}</span>}
      </button>
    </li>
  );
  return (
    <Menu className="nd-teams" label={<span className="nd-menu-text">{name}</span>} name={t("frame.teams.now", { team: name })}>
      {(close) => (
        <>
          <ul aria-label={t("frame.teams.label")}>
            {choice(null, t("frame.teams.all"), 0, close)}
            {(teams ?? []).map((team) => choice(team.teamId, team.name, team.attention, close))}
          </ul>
          {teams === null ? <p className="nd-note">{t("frame.teams.unread")}</p> : null}
          <div className="nd-menu-foot">
            {createTeam}
            {owned.map((team) => (
              <Link key={team.team_id} to={`${generatePath(routePath("R9"), { teamId: team.team_id })}?item=projects&new=1`}>
                {t("frame.teams.createProject", { team: team.name })}
              </Link>
            ))}
          </div>
        </>
      )}
    </Menu>
  );
}
