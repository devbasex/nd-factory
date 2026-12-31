import type { FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import type { MessageKey } from "../i18n/translate.ts";
import type { RouteId } from "../routes/route-table.ts";
import { PANEL_WIDTH, SIDE_WIDTH } from "./side-width.ts";

// パネルの配置の土台（docs/nd-factory/panel-layout.md の「ペインとパネル」「パネルの種類」）。
// パネルの配置で描く幅で、サイドバー・チャットのタブ・ページ・文書・進捗・実行の詳細・承認待ちの詳細・エディター・設定・ヘルプを Dockview のパネルとして描くときに使う（screens/frame/panel-layout.tsx）

/** 幅の区切り（styles/ の 640 px と 1024 px）で分けた端末の幅。phone は 640 px 未満、tablet は 640〜1023 px、desktop は 1024 px 以上 */
type DeviceWidth = "phone" | "tablet" | "desktop";

/** パネルの配置の形（docs/nd-factory/panel-layout.md の「幅ごとの形」）。desktop は 4 つのペインの形、tablet はサイドバーと、ほかのすべてをまとめた 1 つのペインの 2 列の形 */
export type LayoutForm = Exclude<DeviceWidth, "phone">;

/** パネルの種類の行。id は、開ける種類では Dockview の部品の名前（addPanel の component）にも使い、描く部品はその名前で引く */
type PanelKind = {
  // タブの題
  title: MessageKey;
  // 種類の名前。「⋯」の今の出現場所に出す。無ければ題と同じ
  name?: MessageKey;
  // 今どの部品を描くか（docs/nd-factory/panel-layout.md の「パネルの種類」の「今どこにあるか」）。page は URL のルートの中身（会話のほか）。
  // files はリポジトリのツリーと検索
  draws: "side-pane" | "sessions" | "approvals" | "files" | "conversation" | "page" | "documents" | "progress" | "scenarios" | "run" | "test" | "waiting" | "editor" | "terminal" | "settings" | "help" | "messages" | "status";
  // 開ける幅
  widths: readonly DeviceWidth[];
  // 出現場所の初期値（docs/nd-factory/panel-layout.md の「出現場所の記憶」）。人が別のペインへ動かした種類は、動かした先を覚えて代わりに使う（kept-layout.ts の homes）
  home: PaneId;
  // 別のペインへ動かせるか。サイドバーとその中身は動かせない
  movable: boolean;
  // タブの「×」と「このパネルを閉じる」で閉じられるか。ページは URL の今の中身なので閉じず、サイドバーとその中身はタブを持たない（畳むのはアクティビティバーと Ctrl B）
  closable: boolean;
  // 何ごとに 1 つ開くか（docs/nd-factory/panel-layout.md の「開ける数」）。panel は 1 つだけで、パネルの id は種類の id と同じ。session は会話ごと、file は開いているファイルごと、terminal は開いているターミナルごと、row は承認待ちの一覧の行ごと、run は実行ごと、test は受け入れテストごと
  one: "panel" | "session" | "file" | "terminal" | "document" | "row" | "run" | "test";
  // 会話のペインか文書のパネルとして、URL が指す中身を描くか。どれかが必ず開いている。設定とヘルプはその横に開くので含めない
  content: boolean;
  // サイドバーの中身か（docs/nd-factory/panel-layout.md の「アクティビティバーとサイドバー」）。表の並びが、サイドバーの中身の並びになる
  // icon はアクティビティバーの絵（24 x 24 の線の path）
  sidebar?: { icon: string };
};

const ALL_WIDTHS: readonly DeviceWidth[] = ["phone", "tablet", "desktop"];

/** 会話のパネルの最も狭い幅（px） */
const CHAT_MIN_WIDTH = 400;
/** 会話の欄の下限に足す、左右の余白とスクロールバーの分（px） */
const CHAT_ROOM = 64;

/**
 * パネルの種類の表。種類を足すときは、ここに 1 行を足す。開く場所は home の列だけで決め、種類ごとの処理を書かない。
 * chat は 1 つのセッションのチャットのタブ（docs/nd-factory/panel-layout.md の「セッションのタブ」）。page は、パネルを持たないルート（R2 など）の中身を描く。
 * side はサイドバーそのもので、sidebar を持つ種類の中身を 1 つ選んで出す。中身は別のペインへ動かせない。
 * documents はサイドバーに出す文書の一覧、document は 1 つの文書のタブ
 */
export const PANEL_KINDS = {
  side: { title: "frame.side.title", draws: "side-pane", home: "side", widths: ALL_WIDTHS, movable: false, closable: false, one: "panel", content: false },
  session: { title: "routes.home.title", draws: "sessions", home: "side", widths: ALL_WIDTHS, movable: false, closable: false, one: "panel", content: false, sidebar: { icon: "M4 5h16v11H10l-5 4v-4H4zM8 9h8M8 12h5" } },
  // 承認待ちの一覧。題と絵はヘッダーのベル（screens/frame/waiting-link.tsx）と同じ。行を押すと、材料は承認待ちの詳細（waiting）に出す
  approvals: { title: "nav.waitingList", draws: "approvals", home: "side", widths: ["tablet", "desktop"], movable: false, closable: false, one: "panel", content: false, sidebar: { icon: "M6 9a6 6 0 1 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 0 0 4 0" } },
  workspace: { title: "frame.panels.workspace", draws: "files", home: "side", widths: ALL_WIDTHS, movable: false, closable: false, one: "panel", content: false, sidebar: { icon: "M3 6h6l2 2h10v11H3z" } },
  search: { title: "frame.panels.search", draws: "files", home: "side", widths: ALL_WIDTHS, movable: false, closable: false, one: "panel", content: false, sidebar: { icon: "M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0M20 20l-4-4" } },
  // 文書の一覧。行を押すと、文書（document）のタブで開く
  documents: { title: "routes.documents.title", draws: "documents", home: "side", widths: ["tablet", "desktop"], movable: false, closable: false, one: "panel", content: false, sidebar: { icon: "M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6" } },
  chat: { title: "local.session.flow", name: "frame.panels.chat", draws: "conversation", home: "main", widths: ALL_WIDTHS, movable: true, closable: true, one: "session", content: true },
  page: { title: "local.session.flow", name: "frame.panels.page", draws: "page", home: "main", widths: ALL_WIDTHS, movable: true, closable: false, one: "panel", content: true },
  document: { title: "routes.documents.title", name: "frame.panels.document", draws: "documents", home: "main", widths: ALL_WIDTHS, movable: true, closable: true, one: "document", content: true },
  progress: { title: "local.panel.queue", draws: "progress", home: "sub", widths: ALL_WIDTHS, movable: true, closable: true, one: "panel", content: false },
  // ミッションのセッションで選べるシナリオの一覧（docs/nd-factory/mission-scenarios.md の「フロントの一覧」）。ほかのセッションでは出さない
  scenarios: { title: "local.panel.scenarios", draws: "scenarios", home: "sub", widths: ALL_WIDTHS, movable: true, closable: true, one: "panel", content: false },
  // 実行の詳細と、その実行の会話。題は、読めたらその実行の題にする
  run: { title: "local.panel.run", draws: "run", home: "sub", widths: ALL_WIDTHS, movable: true, closable: true, one: "run", content: true },
  // 受け入れテストの詳細（docs/nd-factory/human-checks.md の「詳細」）。題は、読めたらそのテストの Issue の番号と題にする
  test: { title: "local.panel.test", draws: "test", home: "sub", widths: ALL_WIDTHS, movable: true, closable: true, one: "test", content: true },
  waiting: { title: "frame.panels.waiting", draws: "waiting", home: "main", widths: ALL_WIDTHS, movable: true, closable: true, one: "row", content: true },
  editor: { title: "local.panel.editor", draws: "editor", home: "main", widths: ALL_WIDTHS, movable: true, closable: true, one: "file", content: false },
  // ターミナル（docs/nd-factory/terminal-panel.md）。開いたセッションに固定する。題には番号とセッションの名前を付ける
  terminal: { title: "frame.panels.terminal", draws: "terminal", home: "terminal", widths: ["tablet", "desktop"], movable: true, closable: true, one: "terminal", content: false },
  // 設定。初めの配置には置かず、設定のルートを開いたときに開く（docs/nd-factory/panel-layout.md の「設定のパネル」）
  settings: { title: "settings.title", draws: "settings", home: "main", widths: ["tablet", "desktop"], movable: true, closable: true, one: "panel", content: false },
  // ヘルプ。設定と同じく、ヘルプのルートを開いたときに開く。文書を替えても同じタブの中で替わる（docs/nd-factory/help.md の「開き方」）
  help: { title: "routes.help.title", draws: "help", home: "main", widths: ALL_WIDTHS, movable: true, closable: true, one: "panel", content: false },
  // システムメッセージの履歴（docs/nd-factory/detail/system-messages.md の「システムメッセージの履歴」）。URL は持たない。640 px 未満では、同じ中身を 1 つのページで開く
  messages: { title: "systemMessages.history.title", draws: "messages", home: "sub", widths: ["tablet", "desktop"], movable: true, closable: true, one: "panel", content: false },
  // 本人の所有PC の重さと、動いているコンテナ・AI の数（issues/3553/design.md の「パネルの出し方」）。URL と 640 px 未満の開き方は、システムメッセージの履歴と同じ
  status: { title: "frame.panels.status", draws: "status", home: "sub", widths: ["tablet", "desktop"], movable: true, closable: true, one: "panel", content: false },
} as const satisfies Record<string, PanelKind>;

/**
 * 4 つのペイン（docs/nd-factory/panel-layout.md の「ペインとパネル」）。名前は Dockview の組の id にも使う。
 * 下限（px）は、パネルの種類でなくペインに付ける（「大きさ」）。ターミナルペインはメインペインと同じ列に置くので、幅の下限も同じにする
 */
export const PANES = {
  side: { title: "frame.side.title", minWidth: SIDE_WIDTH.min, minHeight: 0 },
  main: { title: "frame.panels.panes.main", minWidth: CHAT_MIN_WIDTH + CHAT_ROOM, minHeight: 120 },
  sub: { title: "frame.panels.panes.sub", minWidth: PANEL_WIDTH.min, minHeight: 0 },
  terminal: { title: "frame.panels.panes.terminal", minWidth: CHAT_MIN_WIDTH + CHAT_ROOM, minHeight: 120 },
} as const satisfies Record<string, { title: MessageKey; minWidth: number; minHeight: number }>;
export type PaneId = keyof typeof PANES;

export const isPaneId = (id: string): id is PaneId => Object.hasOwn(PANES, id);

/** 動かせるパネルを置くペイン。「⋯」に並べる順 */
export const MOVE_PANES = ["main", "sub", "terminal"] as const satisfies readonly PaneId[];

/** 人が動かした種類の出現場所。動かしていない種類は持たず、表の初期値（home）を使う */
export type PanelHomes = Readonly<Partial<Record<PanelKindId, PaneId>>>;

/** その種類のパネルを次に開くペイン */
export const homeOf = (homes: PanelHomes, kind: PanelKindId): PaneId => homes[kind] ?? PANEL_KINDS[kind].home;

/** 種類の名前の文言 */
export const kindName = (kind: PanelKindId): MessageKey => {
  const { title, name }: PanelKind = PANEL_KINDS[kind];
  return name ?? title;
};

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

/** 最初のページ（R2）の履歴の値から、スマートフォンの幅で開いている中身を引く。帯の「リポジトリ」から来たときのほかは、セッションの一覧 */
export const bandKindOf = (state: unknown): BandKind => ((state as { side?: unknown } | null)?.side === "workspace" ? "workspace" : "session");

/** スマートフォンの幅で、帯の「リポジトリ」の上から検索を開いているか */
export const isBandSearch = (state: unknown): boolean => (state as { search?: unknown } | null)?.search === true;

/** スマートフォンの幅で、帯の「リポジトリ」の上から文書の一覧を開く履歴の値。プロジェクトが決まると、R22 の URL へ置き換わる */
export const DOCUMENTS_PAGE_STATE = { showList: true, side: "workspace", documents: true } as const;
export const isBandDocuments = (state: unknown): boolean => (state as { documents?: unknown } | null)?.documents === true;

/** URL を持たず、自分の入口から開く種類と、入口と中身を出すフィーチャートグル。Off なら、開いていたパネルも閉じる */
export const ENTRY_PANELS = { messages: "message_history", status: "status_panel" } as const satisfies Partial<Record<PanelKindId, FeatureFlagName>>;
export type EntryKind = keyof typeof ENTRY_PANELS;
export const isEntryKind = (kind: string): kind is EntryKind => Object.hasOwn(ENTRY_PANELS, kind);

/** トグルが On の種類。人のマークのメニューに並べる順 */
export const entryKindsOn = (flags: ReadonlyMap<string, boolean>): readonly EntryKind[] => (Object.keys(ENTRY_PANELS) as EntryKind[]).filter((kind) => flags.get(ENTRY_PANELS[kind]) === true);

/** スマートフォンの幅で、その種類を 1 つのページで開く履歴の値 */
export const entryPageState = (kind: EntryKind) => ({ showList: true, [kind]: true });
/** 履歴の値が 1 つのページで開く種類。無ければ null */
export const entryPageOf = (state: unknown): EntryKind | null => (Object.keys(ENTRY_PANELS) as EntryKind[]).find((kind) => (state as Partial<Record<EntryKind, unknown>> | null)?.[kind] === true) ?? null;

/** 会話とは別の場所を覚えて開くパネル（screens/frame/dock-places.ts） */
export const DOCK_KINDS = ["progress", "scenarios", "run", "test", "waiting"] as const satisfies readonly PanelKindId[];
export type DockKind = (typeof DOCK_KINDS)[number];

/** ファイルのタブ（エディターのパネル）の id。開いているファイルごとに 1 つで、ファイルの名前も場所も含めない通し番号にする */
export type EditorPanelId = `editor:${number}`;
/** ターミナルのタブの id。開いているターミナルごとに 1 つの通し番号 */
export type TerminalPanelId = `terminal:${number}`;
/** URL の `?panel=editor` が指す、セッションのファイルのタブ。どのファイルかは URL に入れず、そのセッションで最後に見たファイルにする。別の PC へ移したセッションでも同じにするので、PC は含めない（コンテナの ID は移しても変わらない） */
export type SessionFilesId = `files:${string}`;
/** 承認待ちの詳細のパネルの id。一覧の行（R16 の ?item= の値）ごとに 1 つ。どの入口から開いても、同じ依頼は同じ id になる */
export type DetailPanelId = `waiting:${string}`;
/** 実行の詳細のパネルの id。セッションのコンテナの実行（リポジトリと名前）ごとに 1 つ。その実行の会話も同じパネルに出す */
export type RunPanelId = `run:${string}`;
/** 受け入れテストの詳細のパネルの id。セッションのコンテナのテスト（リポジトリと行の ID）ごとに 1 つ */
export type TestPanelId = `test:${string}`;
/** 会話の URL（R17 の ?panel=）で開く詳細（実行の詳細と受け入れテストの詳細）のパネルの id */
export type TalkDetailId = RunPanelId | TestPanelId;
/** 詳細のタブ（docs/nd-factory/panel-layout-waiting.md の「詳細のタブ」）の id。会話のタブから離して枠が描き、次に開いた同じ種類の詳細と入れ替わるプレビューのタブで開く */
export type DetailTabId = DetailPanelId | TalkDetailId;
/** 会話とは別の場所を覚えて開くパネルの id。進捗とシナリオは 1 つだけで、種類の id と同じ */
export type DockPanelId = "progress" | "scenarios" | DetailTabId;

export const sessionFilesId = ({ container_id }: Pick<SessionIds, "container_id">): SessionFilesId => `files:${container_id}`;

export const isSessionFilesId = (id: string): id is SessionFilesId => id.startsWith("files:");

/** セッションのファイルのタブを指す値の、コンテナの ID */
export const containerOfFiles = (id: SessionFilesId): string => id.slice("files:".length);

export const isTerminalPanelId = (id: string): id is TerminalPanelId => /^terminal:\d+$/.test(id);

export const isEditorPanelId = (id: string): id is EditorPanelId => /^editor:\d+$/.test(id);

export const detailPanelId = (item: string): DetailPanelId => `waiting:${item}`;

export const isDetailPanelId = (id: string): id is DetailPanelId => id.startsWith("waiting:");

/** 承認待ちの詳細のパネルの id が指す行 */
export const itemOfDetail = (id: DetailPanelId): string => id.slice("waiting:".length);

/** 実行の詳細のパネルの id。name は、進捗の行の名前（Issue なら `#番号`） */
export const runPanelId = ({ container_id }: Pick<SessionIds, "container_id">, repo: string, name: string): RunPanelId => `run:${container_id}/${encodeURIComponent(repo)}/${encodeURIComponent(name)}`;

const isRunPanelId = (id: string): id is RunPanelId => /^run:[^/]+\/[^/]*\/[^/]*$/.test(id);

/** 受け入れテストの詳細のパネルの id。行の ID はリポジトリが違えば同じになりうるので、リポジトリ（`owner/name`）も含める */
export const testPanelId = ({ container_id }: Pick<SessionIds, "container_id">, repo: string, testId: string): TestPanelId => `test:${container_id}/${encodeURIComponent(repo)}/${encodeURIComponent(testId)}`;

export const isTestPanelId = (id: string): id is TestPanelId => /^test:[^/]+\/[^/]*\/[^/]*$/.test(id);

export const isTalkDetailId = (id: string): id is TalkDetailId => isRunPanelId(id) || isTestPanelId(id);

export const isDetailTabId = (id: string): id is DetailTabId => isDetailPanelId(id) || isTalkDetailId(id);

/** やめたパネルの id。前は、承認待ちの材料を 1 つだけのパネル（waiting）に、文書の一覧を文書のパネルの先頭のタブ（documents）に出していた。覚えた配置から、これらのパネルだけを外す（kept-layout.ts） */
export const RETIRED_PANEL_IDS: readonly string[] = ["waiting", "documents"];

export const isDockPanelId = (id: string): id is DockPanelId => id === "progress" || id === "scenarios" || isDetailTabId(id);

/** そのパネルの種類 */
export const dockKindOfPanel = (id: DockPanelId): DockKind => (id === "progress" || id === "scenarios" ? id : isDetailPanelId(id) ? "waiting" : isTestPanelId(id) ? "test" : "run");

/** ペインをこれより小さくしない大きさ（px）。2 列の形では、640 px でもサイドバーと横に並ぶよう、会話を置くペインもほかのパネルの下限にする */
export function paneLimits(id: PaneId, form: LayoutForm): { minimumWidth: number; minimumHeight: number } {
  const { minWidth, minHeight } = PANES[id];
  return { minimumWidth: form === "tablet" ? Math.min(minWidth, PANEL_WIDTH.min) : minWidth, minimumHeight: minHeight };
}

/** サイドバーを横に並べる幅（styles/ の 640 px の区切りと同じ） */
export const PANED_MEDIA = "(min-width: 640px)";

/** パネルの配置で描く幅（styles/ の 640 px の区切りと同じ。docs/nd-factory/panel-layout.md の「幅ごとの形」） */
export const PANELS_MEDIA = "(min-width: 640px)";

/** 会話の横にパネルを並べない幅。パネルの配置では 2 列の形（tablet）で描き、配置で描かない幅ではパネルが会話を覆う。PANELS_MEDIA とは別の区切りで、パネルの配置で描く幅を広げても変えない */
export const STACKED_MEDIA = "(max-width: 1023px)";

/** 設定のパネルに描くルート（docs/nd-factory/panel-layout.md の「URL と戻る」）。アカウント・自分のマシン・プロジェクト（一覧と設定）・チーム・ndf設定・SaaS 管理 */
const SETTINGS_ROUTES: ReadonlySet<RouteId> = new Set<RouteId>(["R14", "R19", "R27", "R28", "R9", "R23", "R26"]);

/** 会話のペインの横に、自分のルートの中身を描くパネルの種類と、そのルート。URL がほかのパネルを指す間も、最後に開いた URL の中身を持つ */
const ROUTED_PANELS = { settings: SETTINGS_ROUTES, help: new Set<RouteId>(["R30"]) } as const satisfies Partial<Record<PanelKindId, ReadonlySet<RouteId>>>;
export type RoutedKind = keyof typeof ROUTED_PANELS;
export const ROUTED_KINDS = Object.keys(ROUTED_PANELS) as readonly RoutedKind[];

export const isRoutedKind = (kind: string): kind is RoutedKind => Object.hasOwn(ROUTED_PANELS, kind);

/** そのルートの中身を描く、会話のペインの横のパネル。会話・ページ・文書のルートでは null */
export const routedKindOf = (route: RouteId): RoutedKind | null => ROUTED_KINDS.find((kind) => ROUTED_PANELS[kind].has(route)) ?? null;

/** 種類ごとの値を作る */
export const byRoutedKind = <T>(valueOf: (kind: RoutedKind) => T): Record<RoutedKind, T> => ({ settings: valueOf("settings"), help: valueOf("help") });

/** ページのタブでなく、自分のパネルに描くルート。会話・文書・承認待ち・問い合わせ（一覧と承認の詳細） */
export const TAB_ROUTES: ReadonlySet<RouteId> = new Set<RouteId>(["R17", "R22", "R16", "R6"]);

export const isPanelKind = (id: string): id is PanelKindId => Object.hasOwn(PANEL_KINDS, id);

/** チャットのタブが指すセッションの会話（R17 の URL の 3 つの値） */
export type SessionIds = { machine_id: string; container_id: string; session_id: string };

/** 設定とヘルプのほかの、URL が指す中身のタブ。チャットのタブの会話か、ページか、文書のパネルのタブ（URL と履歴の値） */
export type TalkTarget = SessionIds | "page" | { to: string; state?: object };

/** チャットのタブのパネルの id。セッションの会話ごとに 1 つ */
export const chatPanelId = ({ machine_id, container_id, session_id }: SessionIds): string => `chat:${machine_id}/${container_id}/${session_id}`;

/** チャットのタブのパネルの id から、指す会話を引く。チャットのタブの id でなければ null */
export function sessionOfPanel(id: string): SessionIds | null {
  const match = /^chat:([^/]+)\/([^/]+)\/([^/]+)$/.exec(id);
  return match === null ? null : { machine_id: match[1]!, container_id: match[2]!, session_id: match[3]! };
}

/** 会話のペインか文書のパネルとして、URL が指す中身を描くパネルの種類か */
export const isContentKind = (kind: string): boolean => isPanelKind(kind) && PANEL_KINDS[kind].content;

/** パネルの id が、その種類の id として正しいか。会話ごと・ファイルごと・文書ごとの種類はそれを指す id、ほかは種類の id と同じ */
export function isPanelOf(kind: PanelKindId, id: string): boolean {
  switch (PANEL_KINDS[kind].one) {
    case "session":
      return sessionOfPanel(id) !== null;
    case "file":
      // 前の配置に残る、セッションごとのエディター（`editor:<コンテナ>`）と、フロント全体で 1 つだったエディター（種類の id と同じ）も受ける。受けないと、覚えた配置からそのパネルだけを外せない（kept-layout.ts）
      return id.startsWith("editor:") || id === kind;
    case "terminal":
      return isTerminalPanelId(id);
    case "document":
      return id.startsWith("document:");
    case "row":
      return isDetailPanelId(id);
    case "run":
      return isRunPanelId(id);
    case "test":
      return isTestPanelId(id);
    case "panel":
      return id === kind;
  }
}

/** 中身を描き先（screens/frame/panel-hosts.tsx）へ描く種類のうち、1 つだけ開くもの */
export type HostedKindId = "side" | "page" | "progress" | "session" | "approvals" | "documents" | RoutedKind;

/** 初めの大きさ。サイドバーの幅（kept-layout.ts の side）と、会話の横のパネルの幅（nd-panel-width の進捗。サブペインの幅にする） */
export type InitialWidths = { session: number; dock: number };
