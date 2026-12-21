import { useState } from "react";
import { createPath, type Location, matchPath, type Params, useLocation, useNavigate } from "react-router";
import type { RouteDef } from "../../routes/route-table.ts";
import { SETTINGS_ROUTES } from "../../ui/panels.ts";

// 会話の組と設定のパネルに描く中身（docs/nd-factory/panel-layout.md の「設定のパネル」「URL と戻る」）。
// URL はフォーカスのあるパネルの中身を指す。設定のルート（R14・R19・R9・R23）を開くと、設定のパネルを会話の組のタブで開き、
// 会話の組は前に開いていた中身の URL のまま描き続ける。タブを替えると、URL をそのパネルの中身へ置き換える

/** パネルに描く中身。開いたルートと URL と、URL から引いたルートの値 */
export type Shown = { route: RouteDef; location: Location; params: Params };

const shownOf = (route: RouteDef, location: Location): Shown => ({ route, location, params: matchPath(route.path, location.pathname)?.params ?? {} });

/** パネルに描く中身 */
export type PanelRoutes = {
  // 会話の組に描く中身。設定のパネルを URL から直に開き、前に開いた中身が無ければ null。パネルの配置で描かない幅で設定を開いている間も null
  chat: Shown | null;
  // 会話の組の中身を、今の URL でなく、残した URL で描くか
  chatKept: boolean;
  // 設定のパネルに描く中身。閉じていれば null
  settings: Shown | null;
  // 設定のパネルの中身を、残した URL で描くか
  settingsKept: boolean;
  // 今の URL が指すパネル
  focus: "chat" | "settings";
  // 人がタブを選んだ。URL をそのパネルの中身へ置き換える
  onFocus: (kind: "chat" | "settings") => void;
  // 設定のパネルを閉じた。設定を指していた URL は、会話の組の中身へ置き換える
  onCloseSettings: () => void;
};

/**
 * 会話の組と設定のパネルに描く中身を決める。paneled はパネルの配置で描く幅か。描かない幅では、今のルートの中身だけを 1 つ描く。
 * 残す中身は幅に依らず同じに決め、幅が 1024 px を跨いでも、会話の組と設定のパネルの中身を取り違えない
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
  // 残した中身の URL へ、履歴を積まずに移る。会話の組に残したものが無ければ、最初のページ（最後に開いた会話）へ移る
  const focusOn = (shown: Shown | null) => {
    if (shown === null) void navigate("/", { replace: true });
    else void navigate(createPath(shown.location), { replace: true, state: shown.location.state });
  };
  return {
    chat: !inSettings ? { route, location: here, params } : paneled ? chat : null,
    chatKept: inSettings,
    settings,
    settingsKept: !inSettings,
    focus: inSettings ? "settings" : "chat",
    onFocus(kind) {
      if (kind === "chat" && inSettings) focusOn(chat);
      else if (kind === "settings" && !inSettings && settings !== null) focusOn(settings);
    },
    onCloseSettings() {
      setSettings(null);
      if (!inSettings) return;
      setClosing(here.key);
      focusOn(chat);
    },
  };
}
