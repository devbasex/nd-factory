import { createContext } from "react";
import type { DockviewApi } from "dockview-react";
import { type DockKind, type LayoutForm, type SessionIds, type SideKindId } from "../../ui/panels.ts";
import type { CarriedPanels } from "./carried-panels.ts";
import { forgetLayout } from "./kept-layout.ts";
import { type CurrentOf, tabOfTalk } from "./session-tabs.ts";
import type { SidePane } from "./side-pane.ts";

// 枠とパネルの配置（panel-layout.tsx）の間の口。枠はパネルの配置で描かない幅でも作るので、Dockview のコードを読まない（型だけを使う）。
// Dockview は配置を使う幅でだけ遅れて読み込む（docs/nd-factory/panel-layout-build.md の「束ねた JS の量」）

const storage = () => window.localStorage;

/** 枠とパネルの配置の間の口。枠が 1 度だけ作り、パネルの配置が Dockview を結ぶ */
export type PanelDock = {
  // 初めの配置に戻す。パネルの配置を描いていない幅では何もしない
  reset: () => void;
  // その会話か、つながる会話のチャットのタブが開いていれば、そのタブへ移って真を返す（URL は置き換える）。開いていなければ偽
  focusSession: (ids: SessionIds) => boolean;
  // サイドバーが最大化した組の後ろに隠れていれば、見せて真を返す
  revealSide: () => boolean;
  // パネルの配置を描いているか
  readonly bound: () => boolean;
};

// form は、描いている配置の形。carried は、最後に描いた配置が外れるときに残したパネルで、次に描く形が違えば引き継ぐ。currentOf は、つながる会話の今の会話を引く口。
// focused は、1 つずつ出す幅（パネルの配置で描かない幅）との間を移るときに、前の並べ方の本文にあったフォーカス
export type DockState = { api: DockviewApi | null; form: LayoutForm; carried: CarriedPanels | null; focused: Element | null; currentOf: CurrentOf; layout: (api: DockviewApi) => void };

/** 枠が 1 度だけ作る口 */
export function createPanelDock(): PanelDock & { state: DockState } {
  const state: DockState = { api: null, form: "desktop", carried: null, focused: null, currentOf: (ids) => ids, layout: () => {} };
  return {
    state,
    reset() {
      if (state.api === null) return;
      forgetLayout(storage(), state.form);
      state.layout(state.api);
    },
    focusSession(ids) {
      const panel = state.api === null ? undefined : tabOfTalk(state.api, ids, state.currentOf);
      if (panel === undefined) return false;
      panel.api.setActive();
      return true;
    },
    revealSide() {
      const { api } = state;
      const panel = api?.getPanel("side");
      if (api === null || panel === undefined || panel.api.isVisible) return false;
      if (api.hasMaximizedGroup()) api.exitMaximizedGroup();
      panel.api.setActive();
      return true;
    },
    bound: () => state.api !== null,
  };
}

/** パネルの配置を描いている間の口。描いていない幅では null */
export const PanelDockContext = createContext<PanelDock | null>(null);

/** サイドバーの中身を出す。最大化した組の後ろに隠れていれば見せる。もう出していても畳まない */
export function showSideKind(dock: Pick<PanelDock, "revealSide"> | null, side: Pick<SidePane, "show">, kind: SideKindId): void {
  dock?.revealSide();
  side.show(kind);
}

/** 会話の横のパネルを配置から外す。1 つだけの組なら、組を見えなくして場所と大きさを残す */
export function hidePanel(api: DockviewApi, kind: DockKind): void {
  const panel = api.getPanel(kind);
  if (panel === undefined) return;
  if (panel.group.api.isMaximized()) panel.group.api.exitMaximized();
  if (panel.group.panels.length === 1) panel.group.api.setVisible(false);
  else api.removePanel(panel);
}
