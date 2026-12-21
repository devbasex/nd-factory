import type { AddPanelOptions } from "dockview-react";
import type { MessageKey } from "../i18n/translate.ts";
import type { RouteId } from "../routes/route-table.ts";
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
  draws: "side-pane" | "conversation" | "side-panel" | "settings";
  // 開ける幅
  widths: readonly DeviceWidth[];
  // これより狭くしない幅（px）。会話は欄が tokens.json の size.chat.min より狭くならない幅、左ペインは今の分割線の下限、ほかは size.panel-min
  minWidth: number;
  // タブの「×」と「このパネルを閉じる」で閉じられるか。会話は今開いているページの中身なので、セッションのタブ（子の Issue 3）までは閉じない
  closable: boolean;
};

const ALL_WIDTHS: readonly DeviceWidth[] = ["phone", "tablet", "desktop"];

/** 会話のパネルの最も狭い幅（px）。tokens.json の size.chat.min と同じ値（単体テストが照合する） @internal */
export const CHAT_MIN_WIDTH = 400;
/** 会話の欄の下限に足す、左右の余白とスクロールバーの分（px）。ui.css の --nd-chat-room（space.8 と space.4 の 2 つ分）と同じ */
const CHAT_ROOM = 64;
/** 会話のほかのパネルの最も狭い幅（px）。tokens.json の size.panel-min と同じ値（単体テストが照合する） @internal */
export const PANEL_MIN_WIDTH = 280;

/** パネルの種類の表。種類を足すときは、ここに 1 行を足す */
export const PANEL_KINDS = {
  session: { title: "nav.list", draws: "side-pane", widths: ALL_WIDTHS, minWidth: SIDE_WIDTH.min, closable: true },
  chat: { title: "local.session.flow", draws: "conversation", widths: ALL_WIDTHS, minWidth: CHAT_MIN_WIDTH + CHAT_ROOM, closable: false },
  side: { title: "local.sidePanel.name", draws: "side-panel", widths: ALL_WIDTHS, minWidth: PANEL_MIN_WIDTH, closable: true },
  // 設定。初めの配置には置かず、設定のルートを開いたときに会話の組のタブで開く（docs/nd-factory/panel-layout.md の「設定のパネル」）
  settings: { title: "settings.title", draws: "settings", widths: ["desktop"], minWidth: PANEL_MIN_WIDTH, closable: true },
} as const satisfies Record<string, PanelKind>;

export type PanelKindId = keyof typeof PANEL_KINDS;

/** パネルの配置で描く幅（ui.css の 1024 px の区切りと同じ。docs/nd-factory/panel-layout.md の「幅ごとの形」） */
export const PANELS_MEDIA = "(min-width: 1024px)";

/** 設定のパネルに描くルート（docs/nd-factory/panel-layout.md の「今ある操作と URL の行き先」）。アカウント・自分のマシン・チーム・ndf設定 */
export const SETTINGS_ROUTES: ReadonlySet<RouteId> = new Set<RouteId>(["R14", "R19", "R9", "R23"]);

export const isPanelKind = (id: string): id is PanelKindId => Object.hasOwn(PANEL_KINDS, id);

/** 補助パネルの既定の幅（px）。tokens.json の size.panel と同じ値（単体テストが照合する） @internal */
export const PANEL_WIDTH_DEFAULT = 360;

/** 初めの配置の 1 つのパネル。題は描くときに PANEL_KINDS の title を訳して付ける */
// AddPanelOptions は floating と position の組み合わせの union で、Omit を掛けると崩れて addPanel へ渡せなくなる。使う項目だけを Pick で取る
type InitialPanel = Pick<AddPanelOptions, "initialWidth" | "minimumWidth"> & {
  id: PanelKindId;
  component: PanelKindId;
  position?: { referencePanel: PanelKindId; direction: "left" | "right" };
};

/** 初めの配置の大きさ。今の左ペインの幅（nd-side-pane）と補助パネルの幅（nd-panel-width）を引き継ぐ */
export type InitialWidths = { session: number; side: number };

/**
 * 初めの配置。今の並びと同じく、左にセッション（左ペイン）、真ん中に会話、右に補助パネルを置く。
 * 並べた順に Dockview の addPanel へ渡す。会話を先に置き、ほかはその左右へ足す
 */
export function initialLayout(widths: InitialWidths = { session: SIDE_WIDTH.default, side: PANEL_WIDTH_DEFAULT }): readonly InitialPanel[] {
  const panel = (id: PanelKindId): InitialPanel => ({ id, component: id, minimumWidth: PANEL_KINDS[id].minWidth });
  return [
    panel("chat"),
    { ...panel("session"), position: { referencePanel: "chat", direction: "left" }, initialWidth: widths.session },
    { ...panel("side"), position: { referencePanel: "chat", direction: "right" }, initialWidth: widths.side },
  ];
}
