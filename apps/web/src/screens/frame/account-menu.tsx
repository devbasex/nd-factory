import type { ReactNode } from "react";
import { generatePath, Link, useLocation } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Icon } from "../../ui/button.tsx";
import { Menu } from "../../ui/menu.tsx";
import type { Attention } from "../settings/attention.ts";
import { AttentionCount, attentionPath } from "../settings/settings-frame.tsx";
import { ThemePicker } from "./theme-choice.tsx";

export type AccountMenuProps = {
  // 表示の名前。決めていないか読めなければ null
  name: string | null;
  teams: readonly { team_id: string; name: string }[] | null;
  // 「チーム」で開くチーム。ヘッダーで選んだチームか、設定の「チーム」のタブと同じ決め方のチーム。席のあるチームが無ければ null
  team?: string | null;
  // 見られるプロジェクト。「チーム」で開くチームのプロジェクトが 1 つなら、その設定まで開く。読めていなければ null
  projects?: readonly { project_id: string; team_id: string }[] | null;
  // 設定の要対応（web-settings.md の「設定」）。件数を出し、先頭の 1 件を欄の一番上に出す
  attention: readonly Attention[];
  // サインアウトの操作。見本のデータでは null
  signout: ReactNode;
  // 置き場所。横に並べる幅では左ペインの下（名前の欄）、スマートフォンの幅ではヘッダー（マークだけ）に置く
  place?: "side" | "header";
};

/** 「チーム」で開く URL。チームの設定を「プロジェクト」の項目を開いた形で出し、プロジェクトが 1 つならその設定まで開く（team.tsx の項目の値と同じ）。チームが無ければ null @internal */
export function teamSettingsPath(teamId: string | null, projects: readonly { project_id: string; team_id: string }[] | null): string | null {
  if (teamId === null) return null;
  const owned = (projects ?? []).filter((project) => project.team_id === teamId);
  const query = new URLSearchParams(owned.length === 1 ? { item: "projects", project: owned[0]!.project_id } : { item: "projects" });
  return `${generatePath(routePath("R9"), { teamId })}?${query}`;
}

/** 「設定」の下に並べる、項目を開いた形で出す行（fewer-actions.md の「設定の入口」）。値の期限や端末の入れ替えのたびに開く項目だけを置く */
const DIRECT_ITEMS = [
  { item: "secrets", key: "frame.account.secrets" },
  { item: "notifications", key: "frame.account.notifications" },
] as const;

// アカウント欄。設定（とその下のシークレット・通知）・マシン・ndf設定・チーム・サインアウトを開き、配色テーマを選べる。設定の要対応の件数を、欄か印と「設定」に出す。
// 要対応があれば、一番上に 1 件だけ出し、直す項目へ直に移る。出す 1 件は、設定の上の「対応する」がほかの区分から選ぶのと同じ先頭の 1 件（fewer-actions.md の「設定の入口」）。
// 行の数はチームとプロジェクトの数で変えず、「設定」の位置を保つ（web-navigation.md の「ナビゲーション」、#1558）
export function AccountMenu({ name, teams, team = null, projects = null, attention, signout, place = "side" }: AccountMenuProps) {
  const { t } = useI18n();
  const { pathname, search } = useLocation();
  const me = routePath("R14");
  const machines = routePath("R19");
  const ndf = routePath("R23");
  const teamPath = teamSettingsPath(team, projects);
  const count = <AttentionCount count={attention.length} at="settings" />;
  const first = attention[0];
  const here = (to: string) => (pathname === to ? "page" : undefined);
  const hereWith = (to: string) => (`${pathname}${search}` === to ? "page" : undefined);
  const directPath = (item: string) => `${me}?${new URLSearchParams({ item })}`;
  // シークレットか通知を開いていれば、その行だけを今いる所にする
  const settingsHere = DIRECT_ITEMS.some(({ item }) => hereWith(directPath(item)) !== undefined) ? undefined : here(me);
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
          {first === undefined ? null : (
            <ul data-account="attention">
              <li>
                <Link to={attentionPath(first, team)} onClick={close}>
                  {t(first.key)}
                </Link>
              </li>
            </ul>
          )}
          <ul>
            <li>
              <Link to={me} aria-current={settingsHere} onClick={close}>
                {t("frame.account.settings")}
                {count}
              </Link>
            </li>
            {DIRECT_ITEMS.map(({ item, key }) => {
              const to = directPath(item);
              return (
                <li key={item} className="nd-menu-sub">
                  <Link to={to} aria-current={hereWith(to)} onClick={close} data-account={item}>
                    {t(key)}
                  </Link>
                </li>
              );
            })}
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
            {teamPath === null ? null : (
              <li>
                <Link to={teamPath} aria-current={hereWith(teamPath)} onClick={close} data-account="team">
                  {t("frame.account.team")}
                </Link>
              </li>
            )}
          </ul>
          {/* 配色テーマ。設定の「一般」と同じ値を変え、選んだらすぐ出す */}
          <div data-account="theme">
            <ThemePicker />
          </div>
          {signout}
        </>
      )}
    </Menu>
  );
}
