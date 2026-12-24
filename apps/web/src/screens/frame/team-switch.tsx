import type { ReactNode } from "react";
import { generatePath, Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Menu } from "../../ui/menu.tsx";
import { NARROW_MEDIA, useMedia } from "../documents/media.ts";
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
  // 「すべてのチーム」を選べるか。設定の「チーム」は 1 つのチームを開くので出さない
  all?: boolean;
  // チームの名前に添える文（設定の「チーム」の自分の役割）。無ければ添えない
  noteOf?: (teamId: string) => string | null;
  className?: string;
};

// チームの切り替え。ヘッダーでは、選んだチームで枠のセッションの一覧を絞る（web-navigation.md の「ナビゲーション」）。
// 設定の「チーム」も同じ部品で、開くチームを選ぶ（web-settings.md の「設定」）
export function TeamSwitch({ teams, selected, onSelect, owned, createTeam, all = true, noteOf, className = "nd-teams" }: TeamSwitchProps) {
  const { t } = useI18n();
  // スマートフォンの幅のヘッダーには「すべてのチーム」が入らないので、短い名前にする。読み上げの名前も同じ文字にする
  const narrow = useMedia(NARROW_MEDIA);
  const name = teams?.find((team) => team.teamId === selected)?.name ?? t(narrow && className === "nd-teams" ? "frame.teams.allShort" : "frame.teams.all");
  const note = selected === null ? null : (noteOf?.(selected) ?? null);
  const choice = (teamId: string | null, label: string, attention: number, close: () => void) => {
    const added = teamId === null ? null : (noteOf?.(teamId) ?? null);
    return (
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
          {added === null ? null : <span className="nd-note">{added}</span>}
          {attention === 0 ? null : <span className="nd-note">{t("frame.teams.attention", { count: attention })}</span>}
        </button>
      </li>
    );
  };
  return (
    <Menu
      className={className}
      label={
        <span className="nd-menu-text" title={name}>
          {name}
          {note === null ? null : <small>{note}</small>}
        </span>
      }
      name={t("frame.teams.now", { team: note === null ? name : `${name}（${note}）` })}
    >
      {(close) => (
        <>
          <ul aria-label={t("frame.teams.label")}>
            {all ? choice(null, t("frame.teams.all"), 0, close) : null}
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
