import type { DockviewApi, IDockviewPanel } from "dockview-react";
import { useEffect, useLayoutEffect } from "react";
import { type DetailTabId, dockKindOfPanel, type DockPanelId, type EditorPanelId, isContentKind, isDetailTabId, isPanelKind, isSessionFilesId, isTalkDetailId, PANEL_KINDS, ROUTED_KINDS, type RoutedKind, type SessionIds, sessionOfPanel, type TerminalPanelId } from "../../ui/panels.ts";
import { keepsFocus } from "../documents/document-url.ts";
import { tabTitle } from "../local/editor-file-label.tsx";
import { terminalPlacement } from "../local/terminal-panels.ts";
import type { Place } from "../shared/place.tsx";
import { focusCarried, isDockKind, selectCarried } from "./carried-panels.ts";
import { type DockPlaces, idsOfPath, isByFocus, openDocks, talkDocks } from "./dock-places.ts";
import { showDocument } from "./document-tabs.ts";
import { focusInto, focusTab, leaveFile, nextTalk, panelOfUrl } from "./layout-moves.ts";
import { homeIn, type LayoutState, paneIn, quietly, reportShown } from "./layout-state.ts";
import { hidePanel } from "./panel-dock.ts";
import { detailTabs, dropPreviews, isPreview, mergeTabs, pinTab, removePage, showPage, showSession, tabOfTalk, tabPosition } from "./session-tabs.ts";

// 配置を、URL・横のパネルの場所・開いているファイル・サイドバーの開閉に合わせる（docs/nd-factory/panel-layout.md の「URL と戻る」）

/** フォーカスが、パネルの中身にあるか */
const isFocusInBody = (): boolean => document.activeElement?.closest("[data-panel-host]") != null;

/** 進捗のパネルに覚えた、固定したセッションの会話のパス */
export const pinOf = (panel: Pick<IDockviewPanel, "params"> | undefined): string | null => {
  const pin = panel?.params?.["pin"];
  return typeof pin === "string" ? pin : null;
};

function titleNow({ now }: LayoutState, panel: IDockviewPanel): string {
  const kind = panel.api.component;
  const ids = sessionOfPanel(panel.id);
  if (ids !== null) return now.bodies.nameOf(ids) ?? now.t(PANEL_KINDS.chat.title);
  if (kind === "page") return now.pageTitle;
  if (kind === "document" && panel.title !== undefined && panel.title !== panel.id) return panel.title;
  if (isDetailTabId(panel.id)) return now.bodies.detailTitleOf(panel.id) ?? now.t(PANEL_KINDS[dockKindOfPanel(panel.id)].title);
  if (kind === "side") return now.t(PANEL_KINDS[now.sideKind].title);
  const terminal = now.openTerminals.rows.find(({ id }) => id === panel.id);
  if (terminal !== undefined) {
    const { number, talk } = terminal;
    const name = now.bodies.nameOf(talk);
    return name === null ? now.t("local.terminal.title", { number }) : now.t("local.terminal.titleOf", { number, name });
  }
  const file = now.fileLabels.get(panel.id as EditorPanelId);
  if (file !== undefined) return tabTitle(file, now.t("local.editor.unsaved"));
  return isPanelKind(kind) ? now.t(PANEL_KINDS[kind].title) : panel.id;
}

/**
 * パネルの題を、今の言語と名前で付け直す。チャットのタブはセッションの名前（一覧にまだ無ければ「セッション」）、ページは URL のルートの題、
 * 文書は読めた題（読めるまでは「文書」）、承認待ちの詳細と実行の詳細はその行と実行の題（分かるまでは種類の名前）、ファイルのタブは見分けと場所を添えたファイルの名前、
 * ターミナルのタブは番号とセッションの名前
 */
export function retitle(layout: LayoutState, api: DockviewApi): void {
  for (const panel of api.panels) {
    const title = titleNow(layout, panel);
    if (panel.title !== title) panel.api.setTitle(title);
  }
}

/**
 * 描き先をすぐにパネルへ付ける。中身が描く前に文書へ付き、開いた直後にフォーカスを移せる（Slot も同じ所へ付け直す）。
 * 既にパネルの中（Slot の位置）にあれば動かさない。動かすと Slot の位置の外へ出て、Slot の箱の下にずれる
 */
function attachHost(panel: IDockviewPanel, host: HTMLElement): void {
  const content = panel.view.content.element;
  if (!content.contains(host)) content.append(host);
}

/** 設定かヘルプのパネルを、開閉に合わせて出し入れする。足すときは出現場所に置く */
function syncRouted(layout: LayoutState, api: DockviewApi, kind: RoutedKind): void {
  const { routedOpen, hosts, t } = layout.now;
  const panel = api.getPanel(kind);
  if (!routedOpen[kind]) {
    if (panel !== undefined) api.removePanel(panel);
    return;
  }
  attachHost(panel ?? api.addPanel({ id: kind, component: kind, position: { referenceGroup: homeIn(layout, api)(kind) }, title: t(PANEL_KINDS[kind].title), inactive: true }), hosts[kind]);
}

/** 足すタブを、プレビューのタブにするか。一覧の行のダブルクリックで固定を求められていれば（panel-dock.ts の pinPanel）、固定して開く */
function isNewPreview({ now: { dock } }: LayoutState, id: string): boolean {
  const preview = dock.state.pinning !== id;
  dock.state.pinning = null;
  return preview;
}

/**
 * 最後にフォーカスのあった会話のチャットのタブか、URL が指すほかのルートのページか文書のタブを開く。URL が設定かヘルプを指す間は、会話と文書のタブをそのまま残し、
 * どちらにもタブが無ければ、案内を出すページを置く
 */
function showTalk(layout: LayoutState, api: DockviewApi): void {
  const { session, documentUrl, page, pageTitle, focus, t, location } = layout.now;
  const openHome = homeIn(layout, api);
  if (focus !== "talk") {
    if (!api.panels.some(({ api: { component } }) => isContentKind(component) && !isDockKind(component))) showPage(api, pageTitle, openHome);
  } else if (page) showPage(api, pageTitle, openHome);
  else if (documentUrl !== null) {
    showDocument(api, documentUrl, t(PANEL_KINDS.document.title), openHome, keepsFocus(location.state), (id) => isNewPreview(layout, id));
    removePage(api);
  } else if (session === null) removePage(api);
  else showChat(layout, api, session);
}

/**
 * 会話のタブを開く。URL が横のパネルを指していれば、会話はペインの中で見せるだけにし、フォーカスを横のパネルへ移しただけか、同じ会話の実行の詳細を開いたなら、
 * 会話と同じペインで見ている進捗・文書・設定・ヘルプを隠さない
 */
function showChat(layout: LayoutState, api: DockviewApi, ids: SessionIds): void {
  const { panels, bodies, t, location } = layout.now;
  const { url, talk } = panels.places;
  const keeps = isByFocus(location) || (url !== null && isTalkDetailId(url) && layout.talkShown === talk);
  showSession(api, ids, bodies.nameOf(ids) ?? t(PANEL_KINDS.chat.title), url === null ? "active" : keeps ? "kept" : "visible", homeIn(layout, api), bodies.currentOf, bodies.linksKnown);
  layout.talkShown = talk;
}

/** 閉じた会話の中身を出していた横のパネルを、残った会話か一覧に替える */
export function settle(layout: LayoutState, api: DockviewApi): void {
  const { places, leave } = layout.now.panels;
  const paths = new Set([places.talk, ...talkDocks(places).map(({ place }) => place.pathname)]);
  for (const path of paths) {
    const ids = path === null ? null : idsOfPath(path);
    if (ids !== null && tabOfTalk(api, ids, layout.now.bodies.currentOf) === undefined) leave(path!, nextTalk(layout, api));
  }
}

/** 設定かヘルプを見ている間に、会話のペインと文書のパネルの最後のタブを閉じたら、案内のページを置き、見ていたタブを選んだままにする */
export function keepTalk(layout: LayoutState, api: DockviewApi): void {
  const { focus } = layout.now;
  if (focus === "talk") return;
  quietly(layout, () => {
    showTalk(layout, api);
    api.getPanel(focus)?.api.setActive();
  });
}

/** ファイルのタブを、開いているファイルに合わせて出し入れする。どこで閉じても（「×」・確認の後・セッションの削除など）、ここで外す。URL が指していたファイルを外したら真 */
function syncFiles(layout: LayoutState, api: DockviewApi): boolean {
  const { openFiles: { rows }, t } = layout.now;
  const gone = api.panels.filter(({ id, api: { component } }) => component === "editor" && !rows.some((row) => row.id === id));
  for (const panel of gone) hidePanel(api, panel);
  for (const { id, preview } of rows) {
    const panel = api.getPanel(id);
    if (panel === undefined) api.addPanel({ id, component: "editor", title: t(PANEL_KINDS.editor.title), params: { preview }, inactive: true, position: { referenceGroup: homeIn(layout, api)("editor") } });
    else if (isPreview(panel) !== preview) panel.api.updateParameters({ preview });
  }
  return gone.some(({ id }) => id === layout.pointedFile);
}

/** ターミナルのタブを、開いているターミナルに合わせて出し入れする。前にあったペインがあれば、そこへ戻す。返すのは、足したうち、前に出ていたタブ */
function syncTerminals(layout: LayoutState, api: DockviewApi): readonly TerminalPanelId[] {
  const { openTerminals: { rows }, t } = layout.now;
  for (const panel of api.panels.filter(({ id, api: { component } }) => component === "terminal" && !rows.some((row) => row.id === id))) hidePanel(api, panel);
  // 足している間に置き場所が書き換わるので、先に読む
  const added = rows.filter(({ id }) => api.getPanel(id) === undefined).map(({ id, number }) => ({ id, number, ...terminalPlacement(id) }));
  for (const { id, number, pane } of added) {
    const referenceGroup = pane === null ? homeIn(layout, api)("terminal") : paneIn(layout, api, pane);
    api.addPanel({ id, component: "terminal", title: t("local.terminal.title", { number }), inactive: true, position: { referenceGroup } });
  }
  return added.filter(({ isFront }) => isFront).map(({ id }) => id);
}

/** 戻したターミナルを、そのペインの前に出す。フォーカスのあるペインでは、URL の中身を隠さないよう、後ろに置いたままにする */
function showFront(api: DockviewApi, ids: readonly TerminalPanelId[]): void {
  for (const id of ids) {
    const [panel, active] = [api.getPanel(id), api.activePanel];
    if (panel === undefined || panel.group === active?.group) continue;
    panel.api.setActive();
    active?.api.setActive();
  }
}

/**
 * サイドバーを、開閉に合わせて出し入れする。中身はアクティビティバーで選ぶので、タブの列を出さない。
 * 覚えた配置は、列を出した形のものや、サイドバーを最大化したものがあるので、開き直したときもここで合わせる
 */
export function syncSide(layout: LayoutState, api: DockviewApi): void {
  const { now } = layout;
  const panel = api.getPanel("side");
  if (!now.sideOpen) {
    if (panel !== undefined) api.removePanel(panel);
    return;
  }
  const { group } = panel ?? api.addPanel({ id: "side", component: "side", position: { referenceGroup: paneIn(layout, api, "side") }, title: now.t(PANEL_KINDS[now.sideKind].title), inactive: true });
  group.header.hidden = true;
  if (group.api.isMaximized()) group.api.exitMaximized();
}

/** 横のパネルを、出現場所に足す。詳細のタブはプレビューのタブにし、入れ替える前のプレビューのタブ（replaced）と同じペインなら同じ場所に置く */
function addDock(layout: LayoutState, api: DockviewApi, id: DockPanelId, replaced: IDockviewPanel | undefined): IDockviewPanel {
  const kind = dockKindOfPanel(id);
  const params = isDetailTabId(id) ? { preview: isNewPreview(layout, id) } : {};
  const added = api.addPanel({ id, component: kind, title: layout.now.t(PANEL_KINDS[kind].title), params, inactive: true, position: tabPosition(homeIn(layout, api)(kind), replaced) });
  // 実行が動いて開いた進捗を、いつも出ているシナリオの後ろに隠さない。フォーカスは動かさない
  const active = api.activePanel;
  if (id === "progress" && added.group.activePanel?.id === "scenarios" && active?.id !== "scenarios") {
    added.api.setActive();
    active?.api.setActive();
  }
  return added;
}

/** 次の行か実行の詳細を開いたときに入れ替える、同じ種類の前のプレビューのタブ */
function replacedDetail(api: DockviewApi, { url }: DockPlaces): IDockviewPanel | undefined {
  if (url === null || !isDetailTabId(url) || api.getPanel(url) !== undefined) return undefined;
  return detailTabs(api, dockKindOfPanel(url)).find(isPreview);
}

/** 横のパネル 1 つを、開いている場所に合わせて出す */
function showDock(layout: LayoutState, api: DockviewApi, { id, place }: { id: DockPanelId; place: Place }, replaced: IDockviewPanel | undefined): void {
  const panel = api.getPanel(id) ?? addDock(layout, api, id, replaced);
  // 実行の詳細と受け入れテストの詳細は id から URL を作れないので、開き直せるよう URL を覚える
  const to = isTalkDetailId(id) ? `${place.pathname}${place.search}` : undefined;
  if (to !== undefined && panel.params?.["to"] !== to) panel.api.updateParameters({ to });
  if (!panel.group.api.isVisible) api.exitMaximizedGroup();
  attachHost(panel, layout.now.hosts.dock(id));
}

/** 進捗を固定したセッションを、進捗のパネルに覚える */
function keepPin(layout: LayoutState, api: DockviewApi): void {
  const { places } = layout.now.panels;
  const progress = api.getPanel("progress");
  const pin = places.pinned ? (places.progress?.pathname ?? null) : null;
  if (progress !== undefined && pinOf(progress) !== pin) progress.api.updateParameters({ pin });
  // 固定した進捗は会話の部品が描くので、その会話のタブは、次に開いた会話と入れ替えない
  const ids = pin === null ? null : idsOfPath(pin);
  const tab = ids === null ? undefined : tabOfTalk(api, ids, layout.now.bodies.currentOf);
  if (tab !== undefined) pinTab(tab);
}

/** 横のパネルを、開いている場所に合わせて出し入れする */
function showDocks(layout: LayoutState, api: DockviewApi): void {
  const { places, close } = layout.now.panels;
  const replaced = replacedDetail(api, places);
  const open = openDocks(places).filter(({ id }) => id !== replaced?.id);
  for (const dock of open) showDock(layout, api, dock, replaced);
  for (const panel of api.panels.filter((left) => isDockKind(left.api.component) && !open.some(({ id }) => id === left.id))) hidePanel(api, panel);
  if (replaced !== undefined) close(replaced.id as DetailTabId);
  keepPin(layout, api);
}

/** 配置を、URL と横のパネルの場所に合わせる。opened は、URL か会話が替わった（中身を開いた）か */
function sync(layout: LayoutState, api: DockviewApi, opened: boolean): void {
  const { panels, focus } = layout.now;
  if (opened) showTalk(layout, api);
  for (const kind of ROUTED_KINDS) syncRouted(layout, api, kind);
  showDocks(layout, api);
  if (opened) panelOfUrl(layout, api, panels.places.url)?.api.setActive();
  const routed = focus === "talk" ? undefined : api.getPanel(focus);
  if (opened && routed !== undefined && !routed.api.isActive) routed.api.setActive();
  // 開いた中身を、最大化したほかのペインの後ろに隠さない
  if (opened && api.activeGroup?.api.isVisible === false) api.exitMaximizedGroup();
  settle(layout, api);
}

/** 開いたか選んだタブを前に出す。count は前に出し終えた回数。もう出し終えていれば何もせず、undefined を返す */
function raise(layout: LayoutState, api: DockviewApi, raised: { readonly id: string; readonly count: number } | null, count: number): IDockviewPanel | undefined {
  const front = raised !== null && raised.count !== count ? api.getPanel(raised.id) : undefined;
  if (front !== undefined)
    quietly(layout, () => {
      front.api.setActive();
      if (!front.group.api.isVisible) api.exitMaximizedGroup();
    });
  return front;
}

/** もう URL が指しているファイルを開いたときは URL が替わらないので、ここで前に出す */
function raiseFile(layout: LayoutState, api: DockviewApi): void {
  const { raised } = layout.now.openFiles;
  raise(layout, api, raised, layout.raisedCount);
  layout.raisedCount = raised?.count ?? 0;
}

/** 開いたターミナルを前に出し、フォーカスを移す。ターミナルは URL を持たない */
function raiseTerminal(layout: LayoutState, api: DockviewApi): void {
  const { openTerminals: { raised }, hosts } = layout.now;
  const front = raise(layout, api, raised, layout.raisedTerminals);
  layout.raisedTerminals = raised?.count ?? 0;
  if (raised === null || front === undefined) return;
  // 押した入口（検索・コマンド）が消えて、元の要素へフォーカスを戻した後に移す。端末がまだ無ければタブに置き、端末ができたら端末が受ける（terminal-panel.tsx）
  requestAnimationFrame(() => {
    const input = hosts.dock(raised.id).querySelector("textarea");
    if (input === null) focusTab(front);
    else input.focus();
  });
}

/** 前の形から引き継いだパネルとフォーカスを、初めて URL に合わせた後に 1 度だけ戻す */
function focusKept(layout: LayoutState, api: DockviewApi): void {
  const { dock, location } = layout.now;
  const before = layout.carried;
  layout.carried = null;
  const { focused } = dock.state;
  dock.state.focused = null;
  const panel = (before === null ? undefined : selectCarried(api, before, location.key)) ?? api.activePanel;
  if (panel !== undefined) focusCarried(panel, focused);
}

/** 閉じた詳細と一緒に消えたフォーカスを、開いたタブの中へ移す。中身は描き先を付けた後に描かれるので、描き終えてから移す */
function focusOpened(layout: LayoutState, api: DockviewApi): void {
  if (!layout.focusNext) return;
  layout.focusNext = false;
  requestAnimationFrame(() => {
    if (document.activeElement === document.body) focusInto(api.activePanel);
  });
}

/** URL・横のパネルの場所・開いているファイルのどれかが替わった後に、配置を合わせる */
function syncAll(layout: LayoutState, api: DockviewApi, urlKey: string): void {
  const opened = layout.syncedKey !== urlKey;
  layout.syncedKey = urlKey;
  const focusedBody = isFocusInBody();
  let isFileClosed = false;
  quietly(layout, () => void (isFileClosed = syncFiles(layout, api)));
  const front = quietly(layout, () => syncTerminals(layout, api));
  quietly(layout, () => sync(layout, api, opened));
  quietly(layout, () => showFront(api, front));
  raiseFile(layout, api);
  raiseTerminal(layout, api);
  if (opened) layout.focusLost.current = focusedBody && !isFocusInBody();
  focusKept(layout, api);
  if (opened) focusOpened(layout, api);
  reportShown(layout, api);
  layout.quiet = false;
  const { url } = layout.now.panels.places;
  if (isFileClosed && !opened) leaveFile(layout, api);
  else layout.pointedFile = url !== null && isSessionFilesId(url) ? (panelOfUrl(layout, api, url)?.id ?? null) : null;
}

/** 描き直すたびに、配置を今の値に合わせる。ready は、Dockview を結び終えたか */
export function useLayoutSync(layout: LayoutState, ready: boolean): void {
  const { dock, sideOpen, page, focus, routedOpen, panels, openFiles, openTerminals, location, session, bodies: { linksKnown, currentOf, hasDraft } } = layout.now;
  useEffect(() => {
    const { api } = dock.state;
    if (api !== null) quietly(layout, () => syncSide(layout, api));
  }, [sideOpen]);
  // URL の中身か横のパネルの場所が替わったら、配置に出す（「戻る」で前の中身へ戻るときも同じ）。横のパネルの中身がフォーカスを移す前と、設定の中身が描かれる前
  // （useEffect の前、中身の部品の後の兄弟より先）に、描き先をパネルへ付ける
  const urlKey = `${location.key} ${page} ${focus} ${ROUTED_KINDS.filter((kind) => routedOpen[kind])} ${panels.places.talk ?? ""}`;
  useLayoutEffect(() => {
    const { api } = dock.state;
    if (ready && api !== null) syncAll(layout, api, urlKey);
  }, [ready, urlKey, panels.places, openFiles, openTerminals]);
  // 会話のつながりは一覧が届いてから分かり、後から変わるので、描くたびに、つながる会話のタブを 1 つにまとめる
  useLayoutEffect(() => {
    const { api } = dock.state;
    if (ready && api !== null) quietly(layout, () => mergeTabs(api, currentOf, hasDraft));
  });
  // つながりが分かる前に足したタブが、開いていたタブの続きでなければ、ここでプレビューのタブを入れ替える
  useLayoutEffect(() => {
    const { api } = dock.state;
    if (ready && linksKnown && api !== null && session !== null) quietly(layout, () => dropPreviews(api, session, currentOf));
  }, [ready, linksKnown]);
  useEffect(() => {
    const { api } = dock.state;
    if (api !== null) retitle(layout, api);
  });
}
