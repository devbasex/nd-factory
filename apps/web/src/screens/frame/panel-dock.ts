import { createContext } from "react";
import type { DockviewApi } from "dockview-react";
import { chatPanelId, type DockKind, type LayoutForm, type SessionIds } from "../../ui/panels.ts";
import { forgetLayout } from "./kept-layout.ts";

// 枠とパネルの配置（panel-layout.tsx）の間の口。枠は 1024 px 未満でも作るので、Dockview のコードを読まない（型だけを使う）。
// Dockview は配置を使う幅でだけ遅れて読み込む（docs/nd-factory/panel-layout-build.md の「束ねた JS の量」）

const storage = () => window.localStorage;

/** 枠とパネルの配置の間の口。枠が 1 度だけ作り、パネルの配置が Dockview を結ぶ */
export type PanelDock = {
  // 初めの配置に戻す。パネルの配置を描いていない幅では何もしない
  reset: () => void;
  // そのチャットのタブが開いていれば、そのタブへ移って真を返す（URL は置き換える）。開いていなければ偽
  focusSession: (ids: SessionIds) => boolean;
  // サイドバーのパネルが、ほかのタブか最大化した組の後ろに隠れていれば、見せて真を返す
  revealSide: () => boolean;
  // パネルの配置を描いているか
  readonly bound: () => boolean;
};

// form は、描いている配置の形
export type DockState = { api: DockviewApi | null; form: LayoutForm; layout: (api: DockviewApi) => void };

/** 枠が 1 度だけ作る口 */
export function createPanelDock(): PanelDock & { state: DockState } {
  const state: DockState = { api: null, form: "desktop", layout: () => {} };
  return {
    state,
    reset() {
      if (state.api === null) return;
      forgetLayout(storage(), state.form);
      state.layout(state.api);
    },
    focusSession(ids) {
      const panel = state.api?.getPanel(chatPanelId(ids));
      if (panel === undefined) return false;
      panel.api.setActive();
      return true;
    },
    revealSide() {
      const panel = state.api?.getPanel("session");
      if (panel === undefined || panel.api.isVisible) return false;
      if (state.api!.hasMaximizedGroup()) state.api!.exitMaximizedGroup();
      panel.api.setActive();
      return true;
    },
    bound: () => state.api !== null,
  };
}

/** パネルの配置を描いている間の口。検索・コマンドの「初めの配置に戻す」が使う。描いていない幅では null */
export const PanelDockContext = createContext<PanelDock | null>(null);

/** 会話の横のパネルを配置から外す。1 つだけの組なら、組を見えなくして場所と大きさを残す */
export function hidePanel(api: DockviewApi, kind: DockKind): void {
  const panel = api.getPanel(kind);
  if (panel === undefined) return;
  if (panel.group.api.isMaximized()) panel.group.api.exitMaximized();
  if (panel.group.panels.length === 1) panel.group.api.setVisible(false);
  else api.removePanel(panel);
}
