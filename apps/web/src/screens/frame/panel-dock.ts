import { createContext } from "react";
import type { DockviewApi, IDockviewPanel } from "dockview-react";
import type { SessionIds, SideKindId } from "../../ui/panels.ts";
import type { CarriedPanels } from "./carried-panels.ts";
import { type CurrentOf, pinTab, tabOfTalk } from "./session-tabs.ts";
import type { SidePane } from "./side-pane.ts";

// 枠とパネルの配置（panel-layout.tsx）の間の口。枠はパネルの配置で描かない幅でも作るので、Dockview のコードを読まない（型だけを使う）。
// Dockview は配置を使う幅でだけ遅れて読み込む（docs/nd-factory/panel-layout-build.md の「束ねた JS の量」）

/** 枠とパネルの配置の間の口。枠が 1 度だけ作り、パネルの配置が Dockview を結ぶ */
export type PanelDock = {
  // 出現場所と大きさを初期値に戻し、開いているパネルを初期値のペインへ移す。パネルの配置を描いていない幅では何もしない
  reset: () => void;
  // その会話か、つながる会話のチャットのタブが開いていれば、そのタブへ移って真を返す（URL は置き換える）。開いていなければ偽
  focusSession: (ids: SessionIds) => boolean;
  // サイドバーが最大化したペインの後ろに隠れていれば、見せて真を返す
  revealSide: () => boolean;
  // その詳細（承認待ちの詳細・実行の詳細）か文書のタブを固定する。まだ開いていなければ、次に開いたときに固定する（一覧の行のダブルクリックは、開くのを待たずに届く）
  pinPanel: (id: string) => void;
  // 開いている文書のタブを、前に出さずに URL（to）の版に替える
  retargetDocument: (id: string, to: string) => void;
  // システムメッセージの履歴を開く。もう開いていれば、そのタブへ移る。配置を描き終える前なら、描き終えてから開く
  openMessages: () => void;
  // パネルの配置を描いているか
  readonly bound: () => boolean;
};

// carried は、最後に描いた配置が外れるときに残したパネルで、次に描く形が違えば引き継ぐ。currentOf は、つながる会話の今の会話を引く口。
// pinning は、開いたら固定する詳細（承認待ちの詳細・実行の詳細）か文書のタブの id。
// opensMessages は、配置を描き終えたらシステムメッセージの履歴を開くか。
// focused は、1 つずつ出す幅（パネルの配置で描かない幅）との間を移るときに、前の並べ方の本文にあったフォーカス
export type DockState = { api: DockviewApi | null; carried: CarriedPanels | null; focused: Element | null; currentOf: CurrentOf; pinning: string | null; opensMessages: boolean; layout: (api: DockviewApi) => void; openMessages: (api: DockviewApi) => void };

/** 枠が 1 度だけ作る口 */
export function createPanelDock(): PanelDock & { state: DockState } {
  const state: DockState = { api: null, carried: null, focused: null, currentOf: (ids) => ids, pinning: null, opensMessages: false, layout: () => {}, openMessages: () => {} };
  return {
    state,
    reset() {
      if (state.api !== null) state.layout(state.api);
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
    pinPanel(id) {
      const panel = state.api?.getPanel(id);
      if (panel === undefined) state.pinning = id;
      else pinTab(panel);
    },
    retargetDocument(id, to) {
      state.api?.getPanel(id)?.api.updateParameters({ to });
    },
    openMessages() {
      if (state.api === null) state.opensMessages = true;
      else state.openMessages(state.api);
    },
    bound: () => state.api !== null,
  };
}

/** パネルの配置を描いている間の口。描いていない幅では null */
export const PanelDockContext = createContext<PanelDock | null>(null);

/** サイドバーの検索の名前の欄を開く口。take は、開いた後にその欄がフォーカスを受けてよいかを 1 度だけ返す */
export type FileSearchEntry = { open: () => void; take: () => boolean };
/** エディターの Ctrl P と検索・コマンドが使う。サイドバーを出さない幅では null */
export const FileSearchContext = createContext<FileSearchEntry | null>(null);

/** サイドバーの中身を出す。最大化したペインの後ろに隠れていれば見せる。もう出していても畳まない */
export function showSideKind(dock: Pick<PanelDock, "revealSide"> | null, side: Pick<SidePane, "show">, kind: SideKindId): void {
  dock?.revealSide();
  side.show(kind);
}

/** 会話の横のパネルを配置から外す。最後のパネルなら、ペインごと消える */
export function hidePanel(api: DockviewApi, panel: IDockviewPanel): void {
  if (panel.group.api.isMaximized()) panel.group.api.exitMaximized();
  api.removePanel(panel);
}
