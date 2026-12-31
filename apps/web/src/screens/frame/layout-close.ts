import type { DockviewApi, IDockviewPanel } from "dockview-react";
import { useEffect } from "react";
import { type DetailPanelId, type EditorPanelId, isDetailPanelId, isDockPanelId, isEditorPanelId, isEntryKind, isPanelKind, isRoutedKind, isSessionFilesId, isTalkDetailId, isTerminalPanelId, PANEL_KINDS, sessionOfPanel, type TalkTarget } from "../../ui/panels.ts";
import { closeOpenFile, isRead, openFileAt } from "../local/editor-open-files.ts";
import { closeTerminalPanel } from "../local/terminal-panels.ts";
import { BY_FOCUS, idsOfPath, lastDetailTab } from "./dock-places.ts";
import { documentTabs, documentUrlOfPanel } from "./document-tabs.ts";
import { FOCUS_MOVED, focusInto, focusTab, followFocus, goToList, isDocumentOwner, isUnaddressed, nextTalk, panelOfUrl, pathOf } from "./layout-moves.ts";
import { type LayoutState, quietly } from "./layout-state.ts";
import { keepTalk, settle } from "./layout-sync.ts";
import { hidePanel } from "./panel-dock.ts";
import { chatTabs, isSameTalk, tabOfTalk } from "./session-tabs.ts";

// タブの閉じ方（docs/nd-factory/panel-layout.md の「動かし方」）。種類ごとに閉じ、URL の中身を閉じたら次に見るタブへ移る

/** チャットのタブを閉じる。URL の会話を閉じたら、残ったチャットのタブへ移り（URL は置き換える）、無ければ R2 の一覧へ移る */
function closeChat(layout: LayoutState, api: DockviewApi, panel: IDockviewPanel): void {
  const { location, panels, bodies } = layout.now;
  const at = idsOfPath(location.pathname);
  // 実行の詳細と受け入れテストの詳細とファイルのタブは、会話のタブを閉じても残すので、URL もそのタブを指したままにする
  const { url } = panels.places;
  const isKept = url !== null && (isTalkDetailId(url) || isSessionFilesId(url)) && panelOfUrl(layout, api, url) !== undefined;
  const onUrl = at !== null && !isKept && isSameTalk(at, sessionOfPanel(panel.id)!, bodies.currentOf);
  quietly(layout, () => api.removePanel(panel));
  const next = nextTalk(layout, api);
  settle(layout, api);
  if (!onUrl) return keepTalk(layout, api);
  if (next === null) goToList(layout);
  else void layout.now.navigate(next, { replace: true });
}

/** 文書のタブを閉じる。URL の中身を閉じたら、残ったチャットか文書のタブへ移り（URL は置き換える）、無ければ R2 の一覧へ移る */
function closeDocument(layout: LayoutState, api: DockviewApi, panel: IDockviewPanel): void {
  const owner = isDocumentOwner(layout, panel);
  quietly(layout, () => api.removePanel(panel));
  if (!owner) return keepTalk(layout, api);
  const next = [api.activePanel, ...chatTabs(api), ...documentTabs(api)].find((left) => left?.api.component === "chat" || left?.api.component === "document");
  if (next === undefined) goToList(layout);
  else if (next.api.component === "chat") void layout.now.navigate(pathOf(layout, next), { replace: true });
  else {
    quietly(layout, () => next.api.setActive());
    void layout.now.navigate(documentUrlOfPanel(next), { replace: true, state: FOCUS_MOVED });
  }
}

/** 設定かヘルプを開く前に見ていた、ページか文書か会話のタブ。もう開いていなければ undefined */
function tabBefore({ now }: LayoutState, api: DockviewApi): IDockviewPanel | undefined {
  if (now.page) return api.getPanel("page");
  if (now.documentUrl !== null) return api.getPanel(now.documentUrl.id);
  return now.session === null ? undefined : tabOfTalk(api, now.session, now.bodies.currentOf);
}

/** 設定かヘルプのタブを閉じた後に見るタブ。前に見ていたページか文書か会話が開いていればそれ、無ければ詳細のタブ・ページ・残ったチャットか文書のタブの順 */
function afterRouted(layout: LayoutState, api: DockviewApi): TalkTarget {
  const detail = lastDetailTab(layout.now.panels.places)?.place;
  const kept = tabBefore(layout, api);
  if (kept === undefined && detail !== undefined) return { to: `${detail.pathname}${detail.search}`, state: BY_FOCUS };
  const next = [kept, api.getPanel("page"), ...chatTabs(api), ...documentTabs(api)].find((panel) => panel !== undefined);
  if (next === undefined || next.id === "page") return "page";
  if (next.api.component === "chat") return idsOfPath(pathOf(layout, next))!;
  return { to: documentUrlOfPanel(next), state: FOCUS_MOVED };
}

/** ファイルのタブを閉じる。保存していない変更があれば、何を閉じるのかが見えるよう、そのファイルを出してから聞く。外すのは、置き場から消えた後（syncFiles） */
function closeFile(panel: IDockviewPanel, id: EditorPanelId): void {
  const file = openFileAt(id)?.file;
  if (file !== undefined && isRead(file) && file.dirty) panel.api.setActive();
  closeOpenFile(id);
}

/** どの URL も指さないパネル（システムメッセージの履歴・ステータス・ターミナル）を外す */
function closeUnaddressed(api: DockviewApi, panel: IDockviewPanel): void {
  hidePanel(api, panel);
  // 閉じたタブと一緒に消えたフォーカスを、残ったタブへ置く
  if (document.activeElement === document.body) focusTab(api.activePanel);
}

/** フォーカスが、そのパネルの中身かタブにあるか */
function hasFocus({ view }: IDockviewPanel): boolean {
  const active = document.activeElement;
  return active !== null && (view.content.element.contains(active) || view.tab.element.closest(".dv-tab")?.contains(active) === true);
}

/** 依頼の詳細を閉じた後に、URL を移すタブ。group（閉じたペイン）で見えるタブを先にし、無ければ会話、ほかのペインで見えるタブの順。依頼の詳細と、どの URL も指さないパネルは選ばない */
function tabAfterDetail(api: DockviewApi, group: IDockviewPanel["group"], own: IDockviewPanel | undefined): IDockviewPanel | undefined {
  const inPane = api.groups.filter((left) => left === group).flatMap((left) => [left.activePanel, ...left.panels]);
  return [...inPane, own, ...api.groups.map(({ activePanel }) => activePanel), ...api.panels].find(
    (panel) => panel !== undefined && !isDetailPanelId(panel.id) && panel.api.component !== "side" && !isUnaddressed(panel.api.component),
  );
}

/**
 * 承認待ちの詳細を、固定していてもどのペインにあっても閉じ、依頼でないタブへ移る。続けて押したときに読んでいない依頼へ答えないよう、ほかの依頼の詳細へは URL もフォーカスも移さない。
 * フォーカスは、閉じる詳細にあったときだけ移す。同じペインにほかの依頼の詳細しか残らなければ、代わりに見えるその詳細の id を返す
 */
export function closeDetail(layout: LayoutState, api: DockviewApi, id: DetailPanelId): DetailPanelId | null {
  const panel = api.getPanel(id);
  if (panel === undefined) return null;
  const { panels, focus } = layout.now;
  const { group } = panel;
  const active = api.activePanel;
  const [onUrl, wasFront, focused] = [panels.places.url === id, group.activePanel === panel, hasFocus(panel)];
  const own = focus === "talk" ? tabBefore(layout, api) : api.getPanel(focus);
  let next: IDockviewPanel | undefined;
  quietly(layout, () => {
    hidePanel(api, panel);
    // Dockview は前に見ていたタブを出すので、それがほかの依頼なら、同じペインの依頼でないタブに替える
    if (wasFront && group.activePanel !== undefined && isDetailPanelId(group.activePanel.id)) [own, ...group.panels].find((left) => left?.group === group && !isDetailPanelId(left.id))?.api.setActive();
    if (onUrl) next = tabAfterDetail(api, group, own);
    else next = active === panel ? (own ?? tabAfterDetail(api, group, own)) : active;
    if (next?.api.isActive === false) next.api.setActive();
  });
  panels.drop(id);
  if (onUrl && next === undefined) goToList(layout);
  else if (onUrl) followFocus(layout, next);
  if (focused && next !== undefined) focusInto(next);
  else layout.focusNext = focused && onUrl;
  const front = wasFront ? group.activePanel?.id : undefined;
  return front !== undefined && isDetailPanelId(front) ? front : null;
}

/** 種類ごとの閉じ方で、パネルを閉じる */
export function closePanel(layout: LayoutState, panel: IDockviewPanel): void {
  const { dock, panels, onCloseRouted } = layout.now;
  const kind = panel.api.component;
  if (isEditorPanelId(panel.id)) return closeFile(panel, panel.id);
  if (isDockPanelId(panel.id)) return panels.close(panel.id);
  const { api } = dock.state;
  if (api === null) return;
  if (kind === "chat") closeChat(layout, api, panel);
  else if (kind === "document") closeDocument(layout, api, panel);
  else if (isRoutedKind(kind)) onCloseRouted(kind, afterRouted(layout, api));
  else if (isEntryKind(kind)) closeUnaddressed(api, panel);
  else if (isTerminalPanelId(panel.id)) {
    closeUnaddressed(api, panel);
    closeTerminalPanel(panel.id);
  }
}

/**
 * タブにフォーカスして Delete で閉じる。Dockview のタブの列も Delete と Backspace でパネルを閉じるので、その前（捕まえる側）で受け、
 * 種類ごとの閉じ方（横のパネルを閉じる・チャットのタブを外す）へつなぐ。閉じられない種類（ページ）は閉じない
 */
export function useCloseKeys(layout: LayoutState): void {
  useEffect(() => {
    const element = layout.root.current;
    if (element === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.key !== "Delete" && event.key !== "Backspace") || !(event.target instanceof HTMLElement) || !event.target.classList.contains("dv-tab")) return;
      event.preventDefault();
      event.stopPropagation();
      const id = event.target.querySelector<HTMLElement>("[data-layout-panel]")?.dataset["layoutPanel"];
      const panel = id === undefined ? undefined : layout.now.dock.state.api?.getPanel(id);
      const kind = panel?.api.component;
      if (panel !== undefined && kind !== undefined && isPanelKind(kind) && PANEL_KINDS[kind].closable) closePanel(layout, panel);
    };
    element.addEventListener("keydown", onKeyDown, { capture: true });
    return () => element.removeEventListener("keydown", onKeyDown, { capture: true });
  }, []);
}
