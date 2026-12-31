import type { DockviewApi, IDockviewPanel } from "dockview-react";
import { routePath } from "../../routes/route-table.ts";
import { containerOfFiles, type DockPanelId, type EditorPanelId, isDockPanelId, isEditorPanelId, isEntryKind, isRoutedKind, isSessionFilesId, sessionFilesId, sessionOfPanel } from "../../ui/panels.ts";
import { lastSeenFile, openFileAt } from "../local/editor-open-files.ts";
import { sessionPath } from "../local/session-nav.tsx";
import { withPanel } from "../local/side-panel.tsx";
import { BY_FOCUS, dockPlace, type DockPlaces, idsOfPath } from "./dock-places.ts";
import { documentUrlOfPanel } from "./document-tabs.ts";
import { focusMain } from "./focus-main.ts";
import { type LayoutState, quietly } from "./layout-state.ts";
import { chatTabs, isSameTalk } from "./session-tabs.ts";

// フォーカスのあるパネルに URL を合わせる（docs/nd-factory/panel-layout.md の「URL と戻る」）

/** フォーカスの移動で URL を文書へ替えたときに、履歴の値に付ける印。文書の中の移動でないので、読んでいた位置を動かさない */
export const FOCUS_MOVED = { panelFocus: true } as const;

/** そのパネルのペインで選んでいるタブへ、フォーカスを移す */
export function focusTab(panel: IDockviewPanel | undefined): void {
  panel?.group.element.querySelector<HTMLElement>(".dv-tab.dv-active-tab")?.focus();
}

/** そのパネルの中身へフォーカスを移す。本文の欄が無ければ、タブへ移す */
export function focusInto(panel: IDockviewPanel | undefined): void {
  if (!focusMain(panel?.view.content.element)) focusTab(panel);
}

/** R2 の一覧へ移る。見る中身が残っていないときに使う */
export function goToList(layout: LayoutState): void {
  void layout.now.navigate(routePath("R2"), { replace: true, state: { showList: true } });
}

/** URL が指す横のパネルか、エディターの URL なら、そのセッションで最後に見たファイルのタブ */
export function panelOfUrl(layout: LayoutState, api: DockviewApi, url: DockPlaces["url"]): IDockviewPanel | undefined {
  if (url === null) return undefined;
  const id = isSessionFilesId(url) ? lastSeenFile(layout.now.openFiles.rows, containerOfFiles(url))?.id : url;
  return id === undefined ? undefined : api.getPanel(id);
}

/** 今の URL が、この文書のタブを指しているか */
export function isDocumentOwner(layout: LayoutState, panel: IDockviewPanel): boolean {
  const url = layout.now.documentUrl;
  return layout.now.focus === "talk" && url !== null && url.id === panel.id;
}

/** チャットのタブが指す会話のパス。会話のペインで見ている会話なら開いたときのまま、ほかは今の会話 */
export function pathOf(layout: LayoutState, panel: IDockviewPanel): string {
  const { panels, bodies: { currentOf } } = layout.now;
  const ids = sessionOfPanel(panel.id)!;
  const talk = panels.places.talk === null ? null : idsOfPath(panels.places.talk);
  return sessionPath(talk !== null && isSameTalk(talk, ids, currentOf) ? talk : currentOf(ids));
}

/** 開いているチャットのタブのうち、代わりに見る会話のパス */
export function nextTalk(layout: LayoutState, api: DockviewApi): string | null {
  const active = [layout.lastTalk?.activePanel, chatTabs(api)[0]].find((panel) => panel?.api.component === "chat" && api.getPanel(panel.id) !== undefined);
  return active === undefined ? null : pathOf(layout, active);
}

const pending = ({ following, now }: LayoutState): "dock" | "other" | null => (following?.key === now.location.key ? following.to : null);

function follow(layout: LayoutState, to: "dock" | "other", move: () => void): void {
  layout.following = { key: layout.now.location.key, to };
  move();
}

function followTalk(layout: LayoutState, panel: IDockviewPanel, replace: boolean): void {
  const { location, panels, navigate, dock } = layout.now;
  const path = pathOf(layout, panel);
  const { url, talk } = panels.places;
  const { api } = dock.state;
  const pointed = api === null ? undefined : panelOfUrl(layout, api, url);
  const before = pending(layout);
  if (location.pathname !== path || talk !== path || before === "other") follow(layout, "other", () => void navigate(path, { replace }));
  // 同じペインにある、同じ会話の横のパネルから会話のタブへ移るとパネルは隠れ、最後のファイルを閉じるとパネルは無くなる。1 つずつ出す幅へ狭めても読み直しても会話が出るよう、URL も会話にする
  else if (before === "dock" || (url !== null && (pointed === undefined || pointed.group === panel.group))) follow(layout, "other", () => void navigate(path, { replace: true, state: BY_FOCUS }));
}

function followDocument(layout: LayoutState, panel: IDockviewPanel, replace: boolean): void {
  if (isDocumentOwner(layout, panel) && pending(layout) === null) return;
  follow(layout, "other", () => void layout.now.navigate(documentUrlOfPanel(panel), { replace, state: FOCUS_MOVED }));
}

function followDock(layout: LayoutState, id: DockPanelId): void {
  const { panels, navigate } = layout.now;
  const place = dockPlace(panels.places, id);
  if (place === null || (panels.places.url === id && pending(layout) === null)) return;
  follow(layout, "dock", () => void navigate({ pathname: place.pathname, search: place.search }, { replace: true, state: { ...(place.state as object | null), ...BY_FOCUS } }));
}

/** ファイルのタブへ移ったら、最後に見たファイルにし、URL をそのセッションのエディターにする。どのファイルかは URL に入れない */
function followFile(layout: LayoutState, id: EditorPanelId): void {
  const at = openFileAt(id);
  const row = layout.now.openFiles.rows.find((one) => one.id === id);
  const ids = row === undefined ? null : idsOfPath(row.talk);
  if (at === null || row === undefined || ids === null) return;
  if (!row.current) at.open.show(row.path);
  if (layout.now.page) return;
  layout.pointedFile = id;
  if (layout.now.panels.places.url === sessionFilesId(ids) && pending(layout) === null) return;
  follow(layout, "dock", () => void layout.now.navigate({ pathname: row.talk, search: withPanel("", { panel: "editor" }) }, { replace: true, state: BY_FOCUS }));
}

/**
 * フォーカスが移ったら、URL をそのパネルの中身にする。フォーカスの移動は履歴に積まない。ページ（R2 など）から会話か文書へ移るときは積み、
 * ページを開いている間に横のパネルへ移っても、ページを閉じない。設定・ヘルプのパネルとページの間の移動は、そのタブで開いていた URL へ置き換える（screens/frame/panel-routes.ts）。
 * サイドバーにフォーカスがある間は、前の URL のままにする
 */
export function followFocus(layout: LayoutState, panel: IDockviewPanel | undefined): void {
  if (panel === undefined) return;
  const kind = panel.api.component;
  if (kind === "chat" || kind === "page") layout.lastTalk = panel.group;
  if (layout.quiet) return;
  if (!isRoutedKind(kind) && kind !== "page") return followContent(layout, panel);
  const { focus, onFocus } = layout.now;
  if (focus !== (kind === "page" ? "talk" : kind)) follow(layout, "other", () => onFocus(kind));
}

/** 会話・文書・ファイル・横のパネルへフォーカスが移ったときの URL */
function followContent(layout: LayoutState, panel: IDockviewPanel): void {
  const { page, focus } = layout.now;
  const replace = focus !== "talk" || !page;
  if (panel.api.component === "chat") followTalk(layout, panel, replace);
  else if (panel.api.component === "document") followDocument(layout, panel, replace);
  else if (isEditorPanelId(panel.id)) followFile(layout, panel.id);
  else if (isDockPanelId(panel.id) && !page) followDock(layout, panel.id);
}

/** どの URL も指さない種類か */
export const isUnaddressed = (kind: string): boolean => isEntryKind(kind) || kind === "terminal";

/** URL が指していたファイルを閉じた後に、隣のタブへ移る。何も残っていなければ R2 の一覧へ移る */
export function leaveFile(layout: LayoutState, api: DockviewApi): void {
  const next = [api.activePanel, layout.lastTalk?.activePanel, ...api.panels].find((panel) => panel != null && panel.api.component !== "side" && !isUnaddressed(panel.api.component) && api.getPanel(panel.id) !== undefined);
  layout.pointedFile = null;
  if (next == null) return goToList(layout);
  quietly(layout, () => next.api.setActive());
  followFocus(layout, next);
  // 閉じたタブか本文と一緒に消えたフォーカスを、移った先のタブへ置く
  if (document.activeElement === document.body) focusTab(next);
}
