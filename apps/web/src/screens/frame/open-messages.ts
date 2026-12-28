import { useContext } from "react";
import { useNavigate } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { routePath } from "../../routes/route-table.ts";
import { MESSAGES_PAGE_STATE } from "../../ui/panels.ts";
import { PanelDockContext } from "./panel-dock.ts";

/**
 * システムメッセージの履歴を開く操作。どの入口（トーストの「ほか N 件」・下端の帯・検索・コマンド・人のマークのメニュー）もこれを使う。
 * パネルの配置を描く幅ではパネルを、描かない幅では 1 つのページを開く。トグルが Off なら null で、入口を出さない
 */
export function useOpenMessages(): (() => void) | null {
  const isOn = useContext(FeatureFlagsContext).get("message_history") === true;
  const dock = useContext(PanelDockContext);
  const navigate = useNavigate();
  if (!isOn) return null;
  return () => (dock === null ? void navigate(routePath("R2"), { state: MESSAGES_PAGE_STATE }) : dock.openMessages());
}
