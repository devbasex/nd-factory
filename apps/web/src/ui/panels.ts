import type { AddPanelOptions } from "dockview-react";
import type { MessageKey } from "../i18n/translate.ts";
import type { RouteId } from "../routes/route-table.ts";
import { PANEL_WIDTH, SIDE_WIDTH } from "./side-width.ts";

// パネルの配置の土台（docs/nd-factory/panel-layout.md の「パネルの種類」「初めの配置」）。
// パネルの配置で描く幅で、サイドバー・チャットのタブ・ページ・文書・進捗・問い合わせ・エディター・設定を Dockview のパネルとして描くときに使う（screens/frame/panel-layout.tsx）

/** 幅の区切り（ui.css の 640 px と 1024 px）で分けた端末の幅。phone は 640 px 未満、tablet は 640〜1023 px、desktop は 1024 px 以上 */
type DeviceWidth = "phone" | "tablet" | "desktop";

/** パネルの配置の形（docs/nd-factory/panel-layout.md の「幅ごとの形」）。desktop は自由に分けられる形、tablet はサイドバーと、ほかのすべてをまとめた 1 つの組の 2 列の形 */
export type LayoutForm = Exclude<DeviceWidth, "phone">;

/** パネルの種類の行。id は、開ける種類では Dockview の部品の名前（addPanel の component）にも使い、描く部品はその名前で引く */
type PanelKind = {
  // タブの題
  title: MessageKey;
  // 今どの部品を描くか（docs/nd-factory/panel-layout.md の「パネルの種類」の「今どこにあるか」）。page は URL のルートの中身（会話のほか）。
  // soon は中身がまだ無い種類で、「これから作ります」を出す
  draws: "side-pane" | "sessions" | "approvals" | "soon" | "conversation" | "page" | "documents" | "progress" | "waiting" | "editor" | "settings";
  // 開ける幅
  widths: readonly DeviceWidth[];
  // これより狭くしない幅（px）。会話は欄が tokens.json の size.chat.min より狭くならない幅、サイドバーとその中身は今の分割線の下限、ほかは size.panel-min
  minWidth: number;
  // タブの「×」と「このパネルを閉じる」で閉じられるか。ページは URL の今の中身なので閉じない
  closable: boolean;
  // 何ごとに 1 つ開くか（docs/nd-factory/panel-layout.md の「開ける数」）。panel は 1 つだけで、パネルの id は種類の id と同じ
  one: "panel" | "session" | "document";
  // 会話の組か文書のパネルとして、URL が指す中身を描くか。どれかが必ず開いている。設定はその横に開くので含めない
  content: boolean;
  // サイドバーの中身か（docs/nd-factory/panel-layout.md の「アクティビティバーとサイドバー」）。表の並びが、サイドバーの中身の並びになる
  // icon はアクティビティバーの絵（24 x 24 の線の path）
  sidebar?: { icon: string };
};

const ALL_WIDTHS: readonly DeviceWidth[] = ["phone", "tablet", "desktop"];

/** 会話のパネルの最も狭い幅（px）。tokens.json の size.chat.min と同じ値（単体テストが照合する） @internal */
export const CHAT_MIN_WIDTH = 400;
/** 会話の欄の下限に足す、左右の余白とスクロールバーの分（px）。ui.css の --nd-chat-room（space.8 と space.4 の 2 つ分）と同じ */
const CHAT_ROOM = 64;

/**
 * パネルの種類の表。種類を足すときは、ここに 1 行を足す。
 * chat は 1 つのセッションのチャットのタブ（docs/nd-factory/panel-layout.md の「セッションのタブ」）。page は、パネルを持たないルート（R2 など）の中身を描き、会話の組のタブの 1 つとして置く。
 * side はサイドバーそのもので、sidebar を持つ種類の中身を 1 つ選んで出す。その中身を別の組へ動かすと、種類ごとのパネルになる。
 * documents と document は文書のパネルで、documents は先頭のタブの一覧、document は 1 つの文書のタブ
 */
export const PANEL_KINDS = {
  side: { title: "frame.side.title", draws: "side-pane", widths: ALL_WIDTHS, minWidth: SIDE_WIDTH.min, closable: true, one: "panel", content: false },
  session: { title: "routes.home.title", draws: "sessions", widths: ALL_WIDTHS, minWidth: SIDE_WIDTH.min, closable: true, one: "panel", content: false, sidebar: { icon: "M4 5h16v11H10l-5 4v-4H4zM8 9h8M8 12h5" } },
  // 承認待ちの一覧。題と絵はヘッダーのベル（screens/frame/waiting-link.tsx）と同じ。行を押すと、材料は問い合わせのパネル（waiting）に出す
  approvals: { title: "nav.waitingList", draws: "approvals", widths: ["tablet", "desktop"], minWidth: SIDE_WIDTH.min, closable: true, one: "panel", content: false, sidebar: { icon: "M6 9a6 6 0 1 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 0 0 4 0" } },
  workspace: { title: "frame.panels.workspace", draws: "soon", widths: ALL_WIDTHS, minWidth: SIDE_WIDTH.min, closable: true, one: "panel", content: false, sidebar: { icon: "M3 6h6l2 2h10v11H3z" } },
  search: { title: "frame.panels.search", draws: "soon", widths: ALL_WIDTHS, minWidth: SIDE_WIDTH.min, closable: true, one: "panel", content: false, sidebar: { icon: "M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0M20 20l-4-4" } },
  chat: { title: "local.session.flow", draws: "conversation", widths: ALL_WIDTHS, minWidth: CHAT_MIN_WIDTH + CHAT_ROOM, closable: true, one: "session", content: true },
  page: { title: "local.session.flow", draws: "page", widths: ALL_WIDTHS, minWidth: CHAT_MIN_WIDTH + CHAT_ROOM, closable: false, one: "panel", content: true },
  documents: { title: "routes.documents.title", draws: "documents", widths: ALL_WIDTHS, minWidth: PANEL_WIDTH.min, closable: true, one: "panel", content: true },
  document: { title: "routes.documents.title", draws: "documents", widths: ALL_WIDTHS, minWidth: PANEL_WIDTH.min, closable: true, one: "document", content: true },
  progress: { title: "local.panel.queue", draws: "progress", widths: ALL_WIDTHS, minWidth: PANEL_WIDTH.min, closable: true, one: "panel", content: false },
  waiting: { title: "frame.panels.waiting", draws: "waiting", widths: ALL_WIDTHS, minWidth: PANEL_WIDTH.min, closable: true, one: "panel", content: true },
  editor: { title: "local.panel.editor", draws: "editor", widths: ALL_WIDTHS, minWidth: PANEL_WIDTH.min, closable: true, one: "panel", content: false },
  // 設定。初めの配置には置かず、設定のルートを開いたときに会話の組のタブで開く（docs/nd-factory/panel-layout.md の「設定のパネル」）
  settings: { title: "settings.title", draws: "settings", widths: ["tablet", "desktop"], minWidth: PANEL_WIDTH.min, closable: true, one: "panel", content: false },
} as const satisfies Record<string, PanelKind>;

type PanelKinds = typeof PANEL_KINDS;

/** 配置に開ける種類 */
export type PanelKindId = keyof PanelKinds;

/** サイドバーの中身の種類 */
export type SideKindId = { [K in keyof PanelKinds]: PanelKinds[K] extends { sidebar: object } ? K : never }[keyof PanelKinds];

/** サイドバーの中身。種類の表の並びのまま */
export const SIDE_KINDS: readonly SideKindId[] = (Object.keys(PANEL_KINDS) as PanelKindId[]).filter((id): id is SideKindId => "sidebar" in PANEL_KINDS[id]);

export const isSideKind = (id: unknown): id is SideKindId => SIDE_KINDS.some((kind) => kind === id);

/** スマートフォンの幅で、下端の帯から 1 つで開く中身（docs/nd-factory/panel-layout.md の「幅ごとの形」） */
export const BAND_KINDS = ["session", "workspace"] as const satisfies readonly SideKindId[];
export type BandKind = (typeof BAND_KINDS)[number];

/** 最初のページ（R2）の履歴の値から、スマートフォンの幅で開いている中身を引く。帯の「作業場所」から来たときのほかは、セッションの一覧 */
export const bandKindOf = (state: unknown): BandKind => ((state as { side?: unknown } | null)?.side === "workspace" ? "workspace" : "session");

/** サイドバーに出す中身。選んだ中身を別の組へ動かしていれば、残りの初めの 1 つ。すべて動かしていれば null */
export const shownSideKind = (kind: SideKindId, moved: readonly SideKindId[]): SideKindId | null => [kind, ...SIDE_KINDS].find((id) => !moved.includes(id)) ?? null;

/** 会話の横に開くパネル。足すときは同じ組のタブに並べる */
export const DOCK_KINDS = ["progress", "waiting", "editor"] as const satisfies readonly PanelKindId[];
export type DockKind = (typeof DOCK_KINDS)[number];

/** パネルをこれより狭くしない幅（px）。2 列の形では、640 px でもサイドバーと横に並ぶよう、会話とページもほかのパネルの下限にする */
export const minWidthOf = (kind: PanelKindId, form: LayoutForm): number => (form === "tablet" ? Math.min(PANEL_KINDS[kind].minWidth, PANEL_WIDTH.min) : PANEL_KINDS[kind].minWidth);

/** サイドバーを横に並べる幅（ui.css の 640 px の区切りと同じ） */
export const PANED_MEDIA = "(min-width: 640px)";

/** パネルの配置で描く幅（ui.css の 1024 px の区切りと同じ。docs/nd-factory/panel-layout.md の「幅ごとの形」） */
export const PANELS_MEDIA = "(min-width: 1024px)";

/** 会話の横にパネルを並べない幅。パネルの配置では 2 列の形（tablet）で描き、配置で描かない幅ではパネルが会話を覆う。PANELS_MEDIA とは別の区切りで、パネルの配置で描く幅を広げても変えない */
export const STACKED_MEDIA = "(max-width: 1023px)";

/** 設定のパネルに描くルート（docs/nd-factory/panel-layout.md の「今ある操作と URL の行き先」）。アカウント・自分のマシン・チーム・ndf設定・SaaS 管理 */
export const SETTINGS_ROUTES: ReadonlySet<RouteId> = new Set<RouteId>(["R14", "R19", "R9", "R23", "R26"]);

/** ページのタブでなく、自分のパネルに描くルート。会話・文書・問い合わせ（一覧と承認の詳細） */
export const TAB_ROUTES: ReadonlySet<RouteId> = new Set<RouteId>(["R17", "R22", "R16", "R6"]);

export const isPanelKind = (id: string): id is PanelKindId => Object.hasOwn(PANEL_KINDS, id);

/** チャットのタブが指すセッションの会話（R17 の URL の 3 つの値） */
export type SessionIds = { machine_id: string; container_id: string; session_id: string };

/** 設定のほかの、URL が指す中身のタブ。チャットのタブの会話か、ページか、文書のパネルのタブ（URL と履歴の値） */
export type TalkTarget = SessionIds | "page" | { to: string; state?: object };

/** チャットのタブのパネルの id。セッションの会話ごとに 1 つ */
export const chatPanelId = ({ machine_id, container_id, session_id }: SessionIds): string => `chat:${machine_id}/${container_id}/${session_id}`;

/** チャットのタブのパネルの id から、指す会話を引く。チャットのタブの id でなければ null */
export function sessionOfPanel(id: string): SessionIds | null {
  const match = /^chat:([^/]+)\/([^/]+)\/([^/]+)$/.exec(id);
  return match === null ? null : { machine_id: match[1]!, container_id: match[2]!, session_id: match[3]! };
}

/** 会話の組か文書のパネルとして、URL が指す中身を描くパネルの種類か */
export const isContentKind = (kind: string): boolean => isPanelKind(kind) && PANEL_KINDS[kind].content;

/** パネルの id が、その種類の id として正しいか。セッションごとの種類は会話を、文書ごとの種類は文書を指す id、ほかは種類の id と同じ */
export function isPanelOf(kind: PanelKindId, id: string): boolean {
  switch (PANEL_KINDS[kind].one) {
    case "session":
      return sessionOfPanel(id) !== null;
    case "document":
      return id.startsWith("document:");
    case "panel":
      return id === kind;
  }
}

/** 初めの配置に置く種類。チャットのタブと文書のパネルは、URL に合わせて後から足す */
type PlacedKindId = "side" | "page" | "progress";

/** 中身を描き先（screens/frame/panel-hosts.tsx）へ描く種類。会話の横のパネルと設定は、開いたときに後から足す */
export type HostedKindId = PlacedKindId | DockKind | "session" | "approvals" | "settings";

/** 初めの配置の 1 つのパネル。題は描くときに PANEL_KINDS の title を訳して付ける。チャットのタブと文書のパネルは URL に合わせて後から足すので、初めの配置には置かない */
// AddPanelOptions は floating と position の組み合わせの union で、Omit を掛けると崩れて addPanel へ渡せなくなる。使う項目だけを Pick で取る
type InitialPanel = Pick<AddPanelOptions, "initialWidth" | "minimumWidth" | "inactive"> & {
  id: PlacedKindId;
  component: PlacedKindId;
  position?: { referencePanel: PanelKindId; direction: "left" | "right" | "within" };
};

/** 初めの配置の大きさ。今のサイドバーの幅（kept-layout.ts の side）と、会話の横のパネルの幅（nd-panel-width の進捗）を引き継ぐ */
export type InitialWidths = { session: number; dock: number };

/**
 * 初めの配置。今の並びと同じく、左にサイドバー、真ん中に会話の組、右に進捗を置く。
 * 2 列の形では、進捗を会話の組の選んでいないタブにし、組をサイドバーと合わせて 2 つにする。
 * 並べた順に Dockview の addPanel へ渡す。真ん中のページを先に置き、ほかはその左右へ足す。URL が会話を指すときは、ページをチャットのタブに替える
 */
export function initialLayout(widths: InitialWidths = { session: SIDE_WIDTH.default, dock: PANEL_WIDTH.default }, form: LayoutForm = "desktop"): readonly InitialPanel[] {
  const panel = (id: InitialPanel["id"]): InitialPanel => ({ id, component: id, minimumWidth: minWidthOf(id, form) });
  return [
    panel("page"),
    { ...panel("side"), position: { referencePanel: "page", direction: "left" }, initialWidth: widths.session },
    form === "tablet"
      ? { ...panel("progress"), position: { referencePanel: "page", direction: "within" }, inactive: true }
      : { ...panel("progress"), position: { referencePanel: "page", direction: "right" }, initialWidth: widths.dock },
  ];
}
