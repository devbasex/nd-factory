import type { AddPanelOptions } from "dockview-react";
import type { MessageKey } from "../i18n/translate.ts";
import { SIDE_WIDTH } from "./side-width.ts";

// パネルの配置の土台（docs/nd-factory/panel-layout.md の「パネルの種類」「初めの配置」）。
// 1024 px 以上で、今の左ペイン・会話・補助パネルを Dockview のパネルとして描くときに使う（screens/frame/panel-layout.tsx）

/** 幅の区切り（ui.css の 640 px と 1024 px）で分けた端末の幅。phone は 640 px 未満、tablet は 640〜1023 px、desktop は 1024 px 以上 */
type DeviceWidth = "phone" | "tablet" | "desktop";

/** パネルの種類の行。id は Dockview の部品の名前（addPanel の component）にも使い、描く部品はその名前で引く */
type PanelKind = {
  // タブの題
  title: MessageKey;
  // 今どの部品を描くか（docs/nd-factory/panel-layout.md の「パネルの種類」の「今どこにあるか」）
  draws: "side-pane" | "conversation" | "side-panel";
  // 開ける幅
  widths: readonly DeviceWidth[];
};

const ALL_WIDTHS: readonly DeviceWidth[] = ["phone", "tablet", "desktop"];

/** パネルの種類の表。種類を足すときは、ここに 1 行を足す */
export const PANEL_KINDS = {
  session: { title: "nav.list", draws: "side-pane", widths: ALL_WIDTHS },
  chat: { title: "local.session.flow", draws: "conversation", widths: ALL_WIDTHS },
  side: { title: "local.sidePanel.name", draws: "side-panel", widths: ALL_WIDTHS },
} as const satisfies Record<string, PanelKind>;

export type PanelKindId = keyof typeof PANEL_KINDS;

/** 補助パネルの既定の幅（px）。tokens.json の size.panel と同じ値（単体テストが照合する） @internal */
export const PANEL_WIDTH_DEFAULT = 360;

/** 初めの配置の 1 つのパネル。題は描くときに PANEL_KINDS の title を訳して付ける */
// AddPanelOptions は floating と position の組み合わせの union で、Omit を掛けると崩れて addPanel へ渡せなくなる。使う項目だけを Pick で取る
type InitialPanel = Pick<AddPanelOptions, "initialWidth"> & {
  id: PanelKindId;
  component: PanelKindId;
  position?: { referencePanel: PanelKindId; direction: "left" | "right" };
};

/**
 * 初めの配置。今の並びと同じく、左にセッション（左ペイン）、真ん中に会話、右に補助パネルを置く。
 * 並べた順に Dockview の addPanel へ渡す。会話を先に置き、ほかはその左右へ足す
 */
export const INITIAL_LAYOUT: readonly InitialPanel[] = [
  { id: "chat", component: "chat" },
  { id: "session", component: "session", position: { referencePanel: "chat", direction: "left" }, initialWidth: SIDE_WIDTH.default },
  { id: "side", component: "side", position: { referencePanel: "chat", direction: "right" }, initialWidth: PANEL_WIDTH_DEFAULT },
];
