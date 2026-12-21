import type { AddPanelOptions } from "dockview-react";
import type { MessageKey } from "../i18n/translate.ts";
import type { RouteId } from "../routes/route-table.ts";
import { SIDE_WIDTH } from "./side-width.ts";

// パネルの配置の土台（docs/nd-factory/panel-layout.md の「パネルの種類」「初めの配置」）。
// 1024 px 以上で、今の左ペイン・チャットのタブ・ページ・補助パネルを Dockview のパネルとして描くときに使う（screens/frame/panel-layout.tsx）

/** 幅の区切り（ui.css の 640 px と 1024 px）で分けた端末の幅。phone は 640 px 未満、tablet は 640〜1023 px、desktop は 1024 px 以上 */
type DeviceWidth = "phone" | "tablet" | "desktop";

/** パネルの種類の行。id は Dockview の部品の名前（addPanel の component）にも使い、描く部品はその名前で引く */
type PanelKind = {
  // タブの題
  title: MessageKey;
  // 今どの部品を描くか（docs/nd-factory/panel-layout.md の「パネルの種類」の「今どこにあるか」）。page は URL のルートの中身（会話のほか）
  draws: "side-pane" | "conversation" | "page" | "side-panel" | "settings";
  // 開ける幅
  widths: readonly DeviceWidth[];
  // これより狭くしない幅（px）。会話は欄が tokens.json の size.chat.min より狭くならない幅、左ペインは今の分割線の下限、ほかは size.panel-min
  minWidth: number;
  // タブの「×」と「このパネルを閉じる」で閉じられるか。ページは URL の今の中身なので閉じない
  closable: boolean;
  // セッションごとに 1 つ開くか（docs/nd-factory/panel-layout.md の「開ける数」）。ほかの種類は 1 つだけで、パネルの id は種類の id と同じ
  perSession: boolean;
};

const ALL_WIDTHS: readonly DeviceWidth[] = ["phone", "tablet", "desktop"];

/** 会話のパネルの最も狭い幅（px）。tokens.json の size.chat.min と同じ値（単体テストが照合する） @internal */
export const CHAT_MIN_WIDTH = 400;
/** 会話の欄の下限に足す、左右の余白とスクロールバーの分（px）。ui.css の --nd-chat-room（space.8 と space.4 の 2 つ分）と同じ */
const CHAT_ROOM = 64;
/** 会話のほかのパネルの最も狭い幅（px）。tokens.json の size.panel-min と同じ値（単体テストが照合する） @internal */
export const PANEL_MIN_WIDTH = 280;

/**
 * パネルの種類の表。種類を足すときは、ここに 1 行を足す。
 * chat は 1 つのセッションのチャットのタブ（docs/nd-factory/panel-layout.md の「セッションのタブ」）。page は、会話のほかのルート（R2・R16 など）の中身を描く。
 * page の行き先がパネルに分かれるまで（子の Issue 4〜6）は、会話の組のタブの 1 つとして置く
 */
export const PANEL_KINDS = {
  session: { title: "nav.list", draws: "side-pane", widths: ALL_WIDTHS, minWidth: SIDE_WIDTH.min, closable: true, perSession: false },
  chat: { title: "local.session.flow", draws: "conversation", widths: ALL_WIDTHS, minWidth: CHAT_MIN_WIDTH + CHAT_ROOM, closable: true, perSession: true },
  page: { title: "local.session.flow", draws: "page", widths: ALL_WIDTHS, minWidth: CHAT_MIN_WIDTH + CHAT_ROOM, closable: false, perSession: false },
  side: { title: "local.sidePanel.name", draws: "side-panel", widths: ALL_WIDTHS, minWidth: PANEL_MIN_WIDTH, closable: true, perSession: false },
  // 設定。初めの配置には置かず、設定のルートを開いたときに会話の組のタブで開く（docs/nd-factory/panel-layout.md の「設定のパネル」）
  settings: { title: "settings.title", draws: "settings", widths: ["desktop"], minWidth: PANEL_MIN_WIDTH, closable: true, perSession: false },
} as const satisfies Record<string, PanelKind>;

export type PanelKindId = keyof typeof PANEL_KINDS;

/** パネルの配置で描く幅（ui.css の 1024 px の区切りと同じ。docs/nd-factory/panel-layout.md の「幅ごとの形」） */
export const PANELS_MEDIA = "(min-width: 1024px)";

/** 設定のパネルに描くルート（docs/nd-factory/panel-layout.md の「今ある操作と URL の行き先」）。アカウント・自分のマシン・チーム・ndf設定 */
export const SETTINGS_ROUTES: ReadonlySet<RouteId> = new Set<RouteId>(["R14", "R19", "R9", "R23"]);

export const isPanelKind = (id: string): id is PanelKindId => Object.hasOwn(PANEL_KINDS, id);

/** チャットのタブが指すセッションの会話（R17 の URL の 3 つの値） */
export type SessionIds = { machine_id: string; container_id: string; session_id: string };

/** 会話の組の中身。チャットのタブの会話か、ページ */
export type TalkTarget = SessionIds | "page";

/** チャットのタブのパネルの id。セッションの会話ごとに 1 つ */
export const chatPanelId = ({ machine_id, container_id, session_id }: SessionIds): string => `chat:${machine_id}/${container_id}/${session_id}`;

/** チャットのタブのパネルの id から、指す会話を引く。チャットのタブの id でなければ null */
export function sessionOfPanel(id: string): SessionIds | null {
  const match = /^chat:([^/]+)\/([^/]+)\/([^/]+)$/.exec(id);
  return match === null ? null : { machine_id: match[1]!, container_id: match[2]!, session_id: match[3]! };
}

/** パネルの id が、その種類の id として正しいか。セッションごとの種類は会話を指す id、ほかは種類の id と同じ */
export const isPanelOf = (kind: PanelKindId, id: string): boolean => (PANEL_KINDS[kind].perSession ? sessionOfPanel(id) !== null : id === kind);

/** 補助パネルの既定の幅（px）。tokens.json の size.panel と同じ値（単体テストが照合する） @internal */
export const PANEL_WIDTH_DEFAULT = 360;

/** 初めの配置の 1 つのパネル。題は描くときに PANEL_KINDS の title を訳して付ける。チャットのタブは URL に合わせて後から足すので、初めの配置には置かない */
// AddPanelOptions は floating と position の組み合わせの union で、Omit を掛けると崩れて addPanel へ渡せなくなる。使う項目だけを Pick で取る
type InitialPanel = Pick<AddPanelOptions, "initialWidth" | "minimumWidth"> & {
  id: Exclude<PanelKindId, "chat">;
  component: Exclude<PanelKindId, "chat">;
  position?: { referencePanel: PanelKindId; direction: "left" | "right" };
};

/** 初めの配置の大きさ。今の左ペインの幅（nd-side-pane）と補助パネルの幅（nd-panel-width）を引き継ぐ */
export type InitialWidths = { session: number; side: number };

/**
 * 初めの配置。今の並びと同じく、左にセッション（左ペイン）、真ん中に会話の組、右に補助パネルを置く。
 * 並べた順に Dockview の addPanel へ渡す。真ん中のページを先に置き、ほかはその左右へ足す。URL が会話を指すときは、ページをチャットのタブに替える
 */
export function initialLayout(widths: InitialWidths = { session: SIDE_WIDTH.default, side: PANEL_WIDTH_DEFAULT }): readonly InitialPanel[] {
  const panel = (id: InitialPanel["id"]): InitialPanel => ({ id, component: id, minimumWidth: PANEL_KINDS[id].minWidth });
  return [
    panel("page"),
    { ...panel("session"), position: { referencePanel: "page", direction: "left" }, initialWidth: widths.session },
    { ...panel("side"), position: { referencePanel: "page", direction: "right" }, initialWidth: widths.side },
  ];
}
