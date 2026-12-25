import { useState } from "react";
import { createPath, type Location, matchPath, type Params, useLocation, useNavigate } from "react-router";
import { type RouteDef, routePath } from "../../routes/route-table.ts";
import { SETTINGS_ROUTES, TAB_ROUTES, type TalkTarget } from "../../ui/panels.ts";
import { sessionPath } from "../local/session-nav.tsx";
import { isDocumentTab } from "../documents/document-url.ts";
import { isWaitingList } from "./dock-places.ts";

// 会話のペインと設定のパネルに描く中身（docs/nd-factory/panel-layout.md の「設定のパネル」「URL と戻る」）。
// URL はフォーカスのあるパネルの中身を指す。設定のルート（R14・R19・R27・R28・R9・R23・R26）を開くと、設定のパネルを開き、
// 会話のペインと文書のパネルと横のパネルは前に開いていた中身のまま描き続ける。タブを替えると、URL をそのパネルの中身へ置き換える

/** パネルに描く中身。開いたルートと URL と、URL から引いたルートの値 */
export type Shown = { route: RouteDef; location: Location; params: Params };

const shownOf = (route: RouteDef, location: Location): Shown => ({ route, location, params: matchPath(route.path, location.pathname)?.params ?? {} });

/** その中身を、会話・文書・承認待ちの詳細のタブに描くか。サイドバーの一覧（承認待ち・文書）を開く URL と、読んでから文書を決める URL では偽で、ページに描く */
export const drawsInTab = ({ route, location }: Pick<Shown, "route" | "location">): boolean => TAB_ROUTES.has(route.id) && !isWaitingList(location) && (route.id !== "R22" || isDocumentTab(location));

/** パネルに描く中身 */
export type PanelRoutes = {
  // 会話のペインか文書のパネルに描く中身。設定のパネルを URL から直に開き、前に開いた中身が無ければ null。パネルの配置で描かない幅で設定を開いている間も null
  chat: Shown | null;
  // その中身を、今の URL でなく、残した URL で描くか
  chatKept: boolean;
  // 設定のパネルに描く中身。閉じていれば null
  settings: Shown | null;
  // 設定のパネルの中身を、残した URL で描くか
  settingsKept: boolean;
  // 今の URL が指すパネル。talk は会話のペインか文書のパネル
  focus: "talk" | "settings";
  // 会話のペインか文書のパネルと、設定のパネルの間で、人がタブを選んだ。URL をそのタブの中身へ置き換える
  onFocus: (target: TalkTarget | "settings") => void;
  // 設定のパネルを閉じた。設定を指していた URL は、次に見るタブの中身へ置き換える
  onCloseSettings: (next: TalkTarget) => void;
};

/**
 * 会話のペインと設定のパネルに描く中身を決める。paneled はパネルの配置で描く幅か。描かない幅では、今のルートの中身だけを 1 つ描く。
 * 残す中身は幅に依らず同じに決め、幅が 640 px と 1024 px を跨いでも、会話のペインと設定のパネルの中身を取り違えない
 */
export function usePanelRoutes(route: RouteDef, params: Params, paneled: boolean): PanelRoutes {
  const here = useLocation();
  const navigate = useNavigate();
  const inSettings = SETTINGS_ROUTES.has(route.id);
  const [chat, setChat] = useState<Shown | null>(null);
  const [settings, setSettings] = useState<Shown | null>(null);
  // 閉じた操作で離れる前の URL の key。離れるまでの間に、設定のパネルを開き直さない
  const [closing, setClosing] = useState<string | null>(null);
  // 前に描いたときと URL が違えば、そのパネルに残す中身を今の URL に替える
  if (!inSettings) {
    // 最初のページ（R2）は残さない。残すと、一覧を読み終えたときに最後に開いた会話へ自分で移り、設定を指す URL を替えてしまう
    const keep = route.id !== "R2";
    if (keep ? chat?.location !== here : chat !== null) setChat(keep ? shownOf(route, here) : null);
  }
  if (inSettings && closing !== here.key && settings?.location !== here) setSettings(shownOf(route, here));
  // 残した中身の URL へ、履歴を積まずに移る
  const focusOn = (shown: Shown) => void navigate(createPath(shown.location), { replace: true, state: shown.location.state });
  // 会話のペインか文書のパネルのタブ（ほかのパネルなら、その場所）の URL へ、履歴を積まずに移る。横のパネルの場所は dock-places.ts が覚えるので、会話はそのパスだけで開く
  const focusTalk = (target: TalkTarget) => {
    if (target !== "page" && "to" in target) void navigate(target.to, { replace: true, state: target.state });
    else if (target !== "page") void navigate(sessionPath(target), { replace: true });
    else if (chat !== null && !drawsInTab(chat)) focusOn(chat);
    // 残した中身が無ければ、最初のページ（最後に開いた会話）へ移る。残した会話か文書のタブを閉じた後なら、それを開き直さず一覧の案内を出す
    else void navigate(routePath("R2"), { replace: true, state: chat === null ? null : { showList: true } });
  };
  return {
    chat: !inSettings ? { route, location: here, params } : paneled ? chat : null,
    chatKept: inSettings,
    settings,
    settingsKept: !inSettings,
    focus: inSettings ? "settings" : "talk",
    onFocus(target) {
      if (target !== "settings") focusTalk(target);
      else if (!inSettings && settings !== null) focusOn(settings);
    },
    onCloseSettings(next) {
      setSettings(null);
      if (!inSettings) return;
      setClosing(here.key);
      focusTalk(next);
    },
  };
}
