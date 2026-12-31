import { type MouseEvent, type ReactNode, useContext } from "react";
import { generatePath, Link, useLocation } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { projectsPath, routePath } from "../../routes/route-table.ts";
import { Icon } from "../../ui/button.tsx";
import { Menu } from "../../ui/menu.tsx";
import type { Attention } from "../settings/attention.ts";
import { AttentionCount, attentionPath } from "../settings/settings-frame.tsx";
import { mergedTitle } from "../settings/settings-index.ts";
import { type EntryKind, entryPageState, PANEL_KINDS } from "../../ui/panels.ts";
import { ReportProblemContext } from "../../ui/report-problem.ts";
import type { BarStop } from "./activity-bar.tsx";
import { badgeCount } from "./bell-items.ts";
import { ThemePicker } from "./theme-choice.tsx";

export type AccountMenuProps = {
  // 表示の名前。決めていないか読めなければ null
  name: string | null;
  teams: readonly { team_id: string; name: string }[] | null;
  // 「チーム」で開くチーム。ヘッダーで選んだチームか、設定の「チーム」のタブと同じ決め方のチーム。席のあるチームが無ければ null
  team?: string | null;
  // 「プロジェクト」で開く path（projects-entry.ts）。設定の「プロジェクト」のタブと同じ
  projects?: string;
  // 設定の要対応（web-settings.md の「設定」）。件数を出し、先頭の 1 件を名前の下に出す
  attention: readonly Attention[];
  // サインアウトの操作。見本のデータでは null
  signout: ReactNode;
  // 開いている設定のパネルのタブへ、開いていた項目のまま移る操作。パネルを開いていなければ null
  focusSettings?: (() => void) | null;
  // 1 つのページで開く入口を出す種類（システムメッセージの履歴・ステータス）。下端の帯とアクティビティバーの入口が無い、スマートフォンの幅だけで渡す
  entries?: readonly EntryKind[];
  // アクティビティバーの人のマークの止まり方。スマートフォンの幅のヘッダーに置くときは渡さない
  stop?: BarStop;
};

/** 「設定」の下に並べる、項目を開いた形で出す行（fewer-actions.md の「設定の入口」）。値の期限や端末の入れ替えのたびに開く項目と、会話から 3 回で止められるようにするプラグイン（plugins.md の「押す回数」）だけを置く。items の先頭を開き、どれを開いていてもその行を今いる所にする */
function directItems(flags: ReadonlyMap<string, boolean>): readonly { items: readonly [string, ...string[]]; key: MessageKey }[] {
  const merged = mergedTitle("secrets", flags);
  return [merged === null ? { items: ["secrets"], key: "frame.account.secrets" } : { items: ["plugins", "secrets"], key: merged }, { items: ["notifications"], key: "frame.account.notifications" }];
}

// アカウントのメニュー。人のマークから開く。設定（とその下のプラグインとシークレット・通知）・マシン・ndf設定・プロジェクト・チーム・サインアウトを開き、配色テーマを選べる。設定の要対応の件数を、人のマークと「設定」に出す。
// 一番上に名前と所属チームの数を出す。要対応があれば、その下に 1 件だけ出し、直す項目へ直に移る。出す 1 件は、設定の上の「対応する」がほかの区分から選ぶのと同じ先頭の 1 件（fewer-actions.md の「設定の入口」）。
// 行の数はチームとプロジェクトの数で変えず、「設定」の位置を保つ（web-navigation.md の「ナビゲーション」、#1558）
export function AccountMenu({ name, teams, team = null, projects = projectsPath(), attention, signout, focusSettings = null, entries = [], stop }: AccountMenuProps) {
  const { t } = useI18n();
  const flags = useContext(FeatureFlagsContext);
  const report = useContext(ReportProblemContext);
  const { pathname, search } = useLocation();
  const me = routePath("R14");
  const machines = routePath("R19");
  const ndf = routePath("R23");
  const teamPath = team === null ? null : generatePath(routePath("R9"), { teamId: team });
  const count = <AttentionCount count={attention.length} at="settings" />;
  const first = attention[0];
  const here = (to: string) => (pathname === to ? "page" : undefined);
  const directPath = (item: string) => `${me}?${new URLSearchParams({ item })}`;
  const direct = directItems(flags).map(({ items, key }) => ({ item: items[0], key, current: items.some((item) => `${pathname}${search}` === directPath(item)) }));
  // 下に並べた行の項目を開いていれば、その行だけを今いる所にする
  const settingsHere = direct.some(({ current }) => current) ? undefined : here(me);
  const badge = badgeCount(attention);
  const title = badge === null ? t("frame.account.title") : `${t("frame.account.title")} ${t("settings.attentionCount", { count: attention.length })}`;
  const openSettings = (event: MouseEvent, close: () => void) => {
    // 別のタブで開く押し方は、リンクに任せる
    if (focusSettings !== null && !(event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)) {
      event.preventDefault();
      focusSettings();
    }
    close();
  };
  // マークと件数だけを見せ、名前と件数は読み上げとツールチップで伝える
  const mark = (
    <>
      <Icon>
        <path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8M4 20a8 8 0 0 1 16 0" />
      </Icon>
      <span className="nd-visually-hidden">{title}</span>
      {badge === null ? null : (
        <span className="nd-count" data-count="settings" aria-hidden="true">
          {badge}
        </span>
      )}
    </>
  );
  return (
    <Menu className="nd-account" nav="account" label={mark} button={{ ...stop, title }} closeOutside={stop !== undefined}>
      {(close) => (
        <>
          {name === null && teams === null ? null : (
            <p className="nd-menu-text" data-account="who">
              {name}
              {teams === null ? null : <small className="nd-note">{t("frame.account.teamCount", { count: teams.length })}</small>}
            </p>
          )}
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
              <Link to={me} aria-current={settingsHere} onClick={(event) => openSettings(event, close)}>
                {t("frame.account.settings")}
                {count}
              </Link>
            </li>
            {direct.map(({ item, key, current }) => (
              <li key={item} className="nd-menu-sub">
                <Link to={directPath(item)} aria-current={current ? "page" : undefined} onClick={close} data-account={item}>
                  {t(key)}
                </Link>
              </li>
            ))}
            {entries.map((kind) => (
              <li key={kind}>
                <Link to={routePath("R2")} state={entryPageState(kind)} onClick={close} data-account={kind}>
                  {t(PANEL_KINDS[kind].title)}
                </Link>
              </li>
            ))}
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
            <li>
              <Link to={projects} aria-current={here(projects)} onClick={close} data-account="projects">
                {t("frame.account.projects")}
              </Link>
            </li>
            {teamPath === null ? null : (
              <li>
                <Link to={teamPath} aria-current={here(teamPath)} onClick={close} data-account="team">
                  {t("frame.account.team")}
                </Link>
              </li>
            )}
            {report === null ? null : (
              <li>
                <button
                  type="button"
                  aria-haspopup="dialog"
                  data-account="report"
                  onClick={() => {
                    close();
                    report();
                  }}
                >
                  {t("report.open")}
                </button>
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
