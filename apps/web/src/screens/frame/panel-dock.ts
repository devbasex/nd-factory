import { createContext } from "react";
import type { DockviewApi } from "dockview-react";
import { chatPanelId, type SessionIds } from "../../ui/panels.ts";
import { forgetLayout } from "./kept-layout.ts";

// 枠とパネルの配置（panel-layout.tsx）の間の口。枠は 1024 px 未満でも作るので、Dockview のコードを読まない（型だけを使う）。
// Dockview は配置を使う幅でだけ遅れて読み込む（docs/nd-factory/panel-layout.md の「束ねた JS の量」）

const storage = () => window.localStorage;

/**
 * 枠とパネルの配置の間の口。枠が 1 度だけ作り、パネルの配置が Dockview を結ぶ。
 * 補助パネルは、開いている間だけ配置に出す（閉じている間は、その組を見えなくして場所を覚える）
 */
export type PanelDock = {
  // 補助パネルを開いた。close は補助パネルを閉じる操作（URL からパネルの値を外す）。返す関数で、閉じたことを知らせる
  openSide: (close: () => void) => () => void;
  // 補助パネルを広げた形（エディターの &wide=1）にするか。広げる間は補助パネルの組を最大化する
  wideSide: (wide: boolean) => void;
  // 初めの配置に戻す。パネルの配置を描いていない幅では何もしない
  reset: () => void;
  // そのチャットのタブが開いていれば、そのタブへ移って真を返す（URL は置き換える）。開いていなければ偽
  focusSession: (ids: SessionIds) => boolean;
  // パネルの配置を描いているか
  readonly bound: () => boolean;
};

export type DockState = { api: DockviewApi | null; sideClose: (() => void) | null; sideOpen: boolean; layout: (api: DockviewApi) => void; showSide: (api: DockviewApi) => void };

/** 枠が 1 度だけ作る口 */
export function createPanelDock(): PanelDock & { state: DockState } {
  const state: DockState = { api: null, sideClose: null, sideOpen: false, layout: () => {}, showSide: () => {} };
  return {
    state,
    openSide(close) {
      state.sideClose = close;
      state.sideOpen = true;
      if (state.api !== null) state.showSide(state.api);
      return () => {
        state.sideClose = null;
        state.sideOpen = false;
        if (state.api !== null) hideSide(state.api);
      };
    },
    wideSide(wide) {
      const group = state.api?.getPanel("side")?.group;
      if (group === undefined) return;
      if (wide && !group.api.isMaximized()) group.api.maximize();
      else if (!wide && group.api.isMaximized()) group.api.exitMaximized();
    },
    reset() {
      if (state.api === null) return;
      forgetLayout(storage());
      state.layout(state.api);
    },
    focusSession(ids) {
      const panel = state.api?.getPanel(chatPanelId(ids));
      if (panel === undefined) return false;
      panel.api.setActive();
      return true;
    },
    bound: () => state.api !== null,
  };
}

/** パネルの配置を描いている間の口。検索・コマンドの「初めの配置に戻す」が使う。描いていない幅では null */
export const PanelDockContext = createContext<PanelDock | null>(null);

/** 補助パネルを配置から外す。1 つだけの組なら、組を見えなくして場所と大きさを残す */
export function hideSide(api: DockviewApi): void {
  const side = api.getPanel("side");
  if (side === undefined) return;
  if (side.group.api.isMaximized()) side.group.api.exitMaximized();
  if (side.group.panels.length === 1) side.group.api.setVisible(false);
  else api.removePanel(side);
}
