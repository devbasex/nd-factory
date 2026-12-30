import type { DockviewApi, DockviewGroupPanel, IDockviewPanel } from "dockview-react";
import { createRef, type ReactNode, type RefObject, useState } from "react";
import { type Location, type NavigateFunction, useLocation, useNavigate } from "react-router";
import { type I18n, useI18n } from "../../i18n/context.ts";
import { type DetailTabId, type EditorPanelId, homeOf, type InitialWidths, isPaneId, isTerminalPanelId, type LayoutForm, type PanelHomes, type PanelKindId, type PaneId, ROUTED_KINDS, type RoutedKind, type SessionIds, type SideKindId, type TalkTarget, type TerminalPanelId } from "../../ui/panels.ts";
import { holdReadings } from "../../ui/panel-body.ts";
import type { OpenDocumentUrl } from "../documents/document-url.ts";
import type { FileLabel } from "../local/editor-file-label.tsx";
import { useOpenFiles } from "../local/editor-open-files.ts";
import { placeTerminals, useTerminalPanels } from "../local/terminal-panels.ts";
import type { CarriedPanels } from "./carried-panels.ts";
import type { DockPanels } from "./dock-places.ts";
import type { DockState } from "./dock-state.ts";
import { keptHomes, keptSizes } from "./kept-layout.ts";
import type { PanelDock } from "./panel-dock.ts";
import type { PanelHosts } from "./panel-hosts.tsx";
import { fitPanes, type OpenHome, openPane, paneFor, paneOf, type PaneSizes, type WantedSizes } from "./panes.ts";
import type { CurrentOf } from "./session-tabs.ts";

// パネルの配置（panel-layout.tsx）が描いている間に持つ値。Dockview の知らせと React の描き直しの両方から読み書きするので、描き直しをまたいで 1 つだけ持つ

export const storage = () => window.localStorage;

// チャットのタブと文書のパネルの中身を描く口。チャットのタブの owner は最後にフォーカスのあった会話か、文書の owner は URL がこのタブを指しているか
export type TabBodies = {
  chat: (ids: SessionIds, owner: boolean) => ReactNode;
  nameOf: (ids: SessionIds) => string | null;
  // 中継の切り替えでつながる会話の、今の会話
  currentOf: CurrentOf;
  // 会話のつながりが分かっているか。一覧を初めて読み終えるまでは偽
  linksKnown: boolean;
  hasDraft: (ids: SessionIds) => boolean;
  document: (projectId: string, owner: boolean) => ReactNode;
  // 詳細のタブの題（その行か実行の題）。まだ分からないか、見られない依頼では null
  detailTitleOf: (id: DetailTabId) => string | null;
};

export type PanelLayoutProps = {
  // 配置の形。描いている間は替えない（形を替えるときは、部品を作り直して、その形で覚えた配置から始め、前の形で開いていたパネルを引き継ぐ）
  form: LayoutForm;
  hosts: PanelHosts;
  dock: PanelDock & { state: DockState };
  // サイドバーを開いているか。畳んでいる間は配置から外す
  sideOpen: boolean;
  // サイドバーに出している中身。題を、読み上げの領域の名前にする
  sideKind: SideKindId;
  // 初めの配置の大きさ（今のサイドバーと、会話の横のパネルの幅）
  widths: InitialWidths;
  // 進捗・実行の詳細・承認待ちの詳細・エディターのパネルが出している場所
  panels: DockPanels;
  // 会話のペインに出す会話。最後にフォーカスのあった会話で、まだ無ければ null
  session: SessionIds | null;
  // 見ている文書。ほかの URL（文書の一覧を含む）では null。設定かヘルプのパネルにフォーカスがある間は、前に見ていた文書のまま
  documentUrl: OpenDocumentUrl | null;
  // 文書のタブを閉じたか、見られなくなって外した
  onDocumentClosed: (id: string) => void;
  // 会話・文書・承認待ちのほかのルートの中身をページのタブに描くか。設定かヘルプのパネルにフォーカスがある間は、前に見ていた中身で決める
  page: boolean;
  // ページのタブの題（そのタブに描くルートの題）
  pageTitle: string;
  // チャットのタブと文書のパネルの中身と、チャットのタブの題にするセッションの名前（一覧にまだ無ければ null）
  bodies: TabBodies;
  // サイドバーのペインの幅を境目で変えたときに呼ぶ。閉じて開き直したときと、初めの配置に戻したときに同じ幅で出す
  onSideWidth: (width: number) => void;
  // 設定とヘルプのパネルを開いているか。開いている間は配置に置き、閉じている間は配置から外す
  routedOpen: Readonly<Record<RoutedKind, boolean>>;
  // 今の URL が指すパネル。talk は設定とヘルプのほかのパネル。変わったら、そのパネルのタブを選ぶ
  focus: "talk" | RoutedKind;
  // 設定・ヘルプのパネルとページのタブの間で、人がタブを選んだ。ほかのパネルへ移るときの URL は、この部品が替える
  onFocus: (target: "page" | RoutedKind) => void;
  // 人が設定かヘルプのタブを閉じた。next は、その後に見るタブ
  onCloseRouted: (kind: RoutedKind, next: TalkTarget) => void;
  // 設定かヘルプのパネルが見えているか（ペインで選んでいるタブか）が変わった
  onRoutedShown: (kind: RoutedKind, shown: boolean) => void;
  // 詳細かファイルかターミナルのタブが見えているか（ペインで選んでいるタブか）が変わった
  onDetailShown: (id: DetailTabId | EditorPanelId | TerminalPanelId, shown: boolean) => void;
  // 開いているファイルごとの、タブに出す値
  fileLabels: ReadonlyMap<EditorPanelId, FileLabel>;
  // 中身の描き先をパネルへ付けた後に、付けるたびに 1 度呼ぶ。中身は文書に付いた描き先へ描き始め、描いた直後に大きさを測る部品が文書の外で測らないようにする
  onPlaced: (kind: PanelKindId) => void;
};

/** 描いている間に 1 つだけ持つ値。now だけは描くたびに替わる */
export type LayoutState = {
  // 最後に描いたときに受け取った値
  now: PanelLayoutProps & { openFiles: ReturnType<typeof useOpenFiles>; openTerminals: ReturnType<typeof useTerminalPanels>; t: I18n["t"]; location: Location; navigate: NavigateFunction };
  readonly root: RefObject<HTMLDivElement | null>;
  // 落とした後のターミナルペインを示す枠
  readonly dropFrame: RefObject<HTMLDivElement | null>;
  // 設定とヘルプのパネルが見えているかの、最後に知らせた値
  readonly shownBefore: Partial<Record<RoutedKind, boolean>>;
  // 人が決めたペインの大きさと、ターミナルペインの形。消えているペインを同じ大きさと形で戻すのに使う
  sizes: PaneSizes;
  // 人が動かした種類の出現場所（docs/nd-factory/panel-layout.md の「出現場所の記憶」）
  homes: PanelHomes;
  // 最後に会話にフォーカスのあったペイン。会話を閉じた後に、代わりに見る会話を選ぶのに使う
  lastTalk: IDockviewPanel["group"] | null;
  // 会話のペインで最後に見せた会話のパス
  talkShown: string | null;
  // 配置を URL に合わせて変えている間は真。その間のフォーカスの移動では URL を変えない。覚えた配置を開き直してから初めて URL に合わせるまでも真
  quiet: boolean;
  // フォーカスに合わせて移ったが、まだ描いていない URL。別のペインの隠れたタブを押すと、Dockview はそのペインで選んでいたタブと、押したタブの 2 回を続けて知らせる。
  // 2 回目では今の URL（now）が古いので、もうその中身を指していると見えても移る。key は移る前の URL の履歴の値
  following: { key: string; to: "dock" | "other" } | null;
  // URL が指しているファイルのタブ。閉じたか消えたときに、隣のタブへ移るのに使う
  pointedFile: string | null;
  // 前に描いた形が違えば、そこで開いていたパネルを引き継ぐ。初めて URL に合わせるまで持つ
  carried: CarriedPanels | null;
  // 最後に配置を合わせた URL
  syncedKey: string | null;
  // 前に出し終えたファイルの回数。形が替わって作り直したときは、前に出し直さない
  raisedCount: number;
  // 前に出し終えたターミナルの回数
  raisedTerminals: number;
  // URL の中身を開いたときに、フォーカスのあった中身が隠れて、フォーカスが外れたか
  readonly focusLost: { current: boolean };
  // 次に URL の中身を開いたら、そのタブの中へフォーカスを移すか。移り先のタブがまだ無いとき（承認待ちの詳細を閉じて一覧へ移るとき）に立てる
  focusNext: boolean;
  // 人が境目を動かした後か。ドラッグとキー（dragSash がポインターの事象に置き換える）のどちらも境目の pointerdown で立て、窓の大きさが変わったら戻す
  sashMoved: boolean;
};

const newState = (now: LayoutState["now"]): LayoutState => ({
  now,
  root: createRef(),
  dropFrame: createRef(),
  shownBefore: {},
  sizes: keptSizes(storage),
  homes: keptHomes(storage),
  lastTalk: null,
  talkShown: null,
  quiet: true,
  following: null,
  pointedFile: null,
  carried: null,
  syncedKey: null,
  raisedCount: now.openFiles.raised?.count ?? 0,
  raisedTerminals: now.openTerminals.raised?.count ?? 0,
  focusLost: { current: false },
  focusNext: false,
  sashMoved: false,
});

/** 配置の値を作り、描くたびに受け取った値へ替える */
export function useLayoutState(props: PanelLayoutProps): LayoutState {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const openFiles = useOpenFiles();
  const openTerminals = useTerminalPanels();
  const now = { ...props, openFiles, openTerminals, t, location, navigate };
  const [layout] = useState(() => newState(now));
  layout.now = now;
  return layout;
}

/** change の間のフォーカスの移動では、URL を変えない */
export function quietly<T>(layout: LayoutState, change: () => T): T {
  const before = layout.quiet;
  layout.quiet = true;
  try {
    return change();
  } finally {
    layout.quiet = before;
  }
}

/** その種類の今の出現場所 */
export const homeNow = (layout: LayoutState, kind: PanelKindId): PaneId => homeOf(layout.homes, kind);

/** ペインを合わせる大きさと形。無ければ初めの大きさと、メインペインの下だけの形 */
export const wantedSizes = ({ sizes, now: { widths } }: LayoutState): WantedSizes => ({ side: widths.session, sub: sizes.sub ?? widths.dock, terminal: sizes.terminal, wide: sizes.wide === true });

/** ペインを覚えた大きさ（無ければ初めの大きさ）へ戻す */
export function fit(layout: LayoutState, api: DockviewApi): void {
  fitPanes(api, wantedSizes(layout));
  layout.sashMoved = false;
}

/** ペインの並びを変え、覚えた大きさに合わせる。ペインを組ごと動かしても、人がパネルを動かしたとは扱わず、読んでいた位置を保つ */
export function rearrange<T>(layout: LayoutState, api: DockviewApi, change: () => T): T {
  const resume = holdReadings();
  const result = quietly(layout, change);
  fit(layout, api);
  resume();
  return result;
}

/** ペインを、今の形で出して返す */
export function paneIn(layout: LayoutState, api: DockviewApi, id: PaneId): DockviewGroupPanel {
  const { sizes, now: { form } } = layout;
  const show = () => openPane(api, id, form, sizes.wide === true);
  return paneOf(api, paneFor(id, form)) === undefined ? rearrange(layout, api, show) : show();
}

/** パネルを足すペイン。2 列の形では、出現場所を使わず 1 つのペインにする（openPane） */
export const homeIn =
  (layout: LayoutState, api: DockviewApi): OpenHome =>
  (kind) =>
    paneIn(layout, api, homeNow(layout, kind));

/** 設定とヘルプのパネルが見えているか（変わったときだけ）と、ターミナルのタブの並びを知らせる */
export function reportShown(layout: LayoutState, api: DockviewApi): void {
  placeTerminals(
    api.groups.flatMap((group) => {
      const pane = layout.now.form === "desktop" && isPaneId(group.id) ? group.id : null;
      return group.panels.flatMap((panel) => (isTerminalPanelId(panel.id) ? [{ id: panel.id, pane, isFront: group.activePanel === panel }] : []));
    }),
  );
  for (const kind of ROUTED_KINDS) {
    const shown = api.getPanel(kind)?.api.isVisible ?? false;
    if (layout.shownBefore[kind] === shown) continue;
    layout.shownBefore[kind] = shown;
    layout.now.onRoutedShown(kind, shown);
  }
}
