import type { DockviewApi, DockviewWillDropEvent, DockviewWillShowOverlayLocationEvent, IDockviewPanel, PositionResolverArgs, PositionResolverResult } from "dockview-react";
import { useContext, useEffect, useLayoutEffect } from "react";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { type DetailPanelId, entryKindsOn, type EntryKind, isEntryKind, isPaneId, isPanelKind, PANEL_KINDS, paneLimits, PANES, type TalkDetailId } from "../../ui/panels.ts";
import { clampWidth, SIDE_WIDTH } from "../../ui/side-width.ts";
import { addCarried, carriedFrom, focusedDock } from "./carried-panels.ts";
import { idsOfPath, isSessionPath } from "./dock-places.ts";
import { reportOpened } from "./dock-state.ts";
import { keepHomes, keepLayout, keepSizes, keptLayout } from "./kept-layout.ts";
import { focusTab, followFocus, nextTalk } from "./layout-moves.ts";
import { closeDetail } from "./layout-close.ts";
import { labelSashes } from "./layout-sashes.ts";
import { fit, homeIn, homeNow, type LayoutState, paneIn, quietly, rearrange, reportShown, storage, wantedSizes } from "./layout-state.ts";
import { pinOf, retitle, syncSide } from "./layout-sync.ts";
import { hidePanel } from "./panel-dock.ts";
import { dropPosition, moveToPane, paneAt, reshape, sizesOf, terminalBox, wideAt } from "./panes.ts";
import { detailTabs, holdsTalk, keepOnePreview, pinTab, showPage, tabOfTalk } from "./session-tabs.ts";

// Dockview と枠の口（panel-dock.ts）を結ぶ。覚えた配置を開き直し、Dockview の知らせを受けて配置を覚え、外れるときに引き継ぐものを残す

/** サイドバーへのドラッグか。ほかの種類は入れないので、枠を出さず、落としても動かさない */
const isOverSide = (event: DockviewWillDropEvent | DockviewWillShowOverlayLocationEvent): boolean => event.group?.id === "side";

/** ポインターの下のペイン。落とす位置を決める口（dropPositionResolver）は、どのペインの上かを渡さない */
function paneUnder(api: DockviewApi, { clientX: x, clientY: y }: { clientX: number; clientY: number }): string | undefined {
  return api.groups.find((group) => {
    const box = group.element.getBoundingClientRect();
    return group.api.isVisible && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
  })?.id;
}

/** 同じペインのタブの列へのドロップか。2 列の形では、タブの順を変えるこのドロップだけを受ける */
const isReorder = (event: DockviewWillShowOverlayLocationEvent): boolean =>
  (event.kind === "tab" || event.kind === "header_space") && event.group !== undefined && event.getData()?.groupId === event.group.id;

/** 下の端へ落とすとターミナルペインに、出ていないペインの側の端へ落とすとそのペインに入れ、ほかはどこへ落としてもそのペインのタブにする */
export const dropResolverOf = (layout: LayoutState) => ({
  resolve: (args: PositionResolverArgs): PositionResolverResult => {
    const { dock, form } = layout.now;
    const { api } = dock.state;
    const pane = api === null || form === "tablet" ? undefined : paneUnder(api, args.event);
    return { position: api === null || pane === undefined || !isPaneId(pane) ? "center" : dropPosition(api, pane, args, layout.sizes.wide === true) };
  },
});

/** 初めの配置の土台（サイドバーと、空のページ）を置く */
function place(layout: LayoutState, api: DockviewApi): void {
  api.clear();
  showPage(api, layout.now.pageTitle, homeIn(layout, api));
  syncSide(layout, api);
  api.getPanel("page")?.api.setActive();
}

/** ターミナルペインを、右端まで広げた形か、メインペインの下だけの形にして、覚える */
function shapeTerminal(layout: LayoutState, api: DockviewApi, wide: boolean): void {
  if (wide === (layout.sizes.wide === true)) return;
  keepSizes(storage, (layout.sizes = { ...layout.sizes, wide }));
  rearrange(layout, api, () => reshape(api, wide));
}

/**
 * 初めの配置に戻す（docs/nd-factory/panel-layout.md の「初めの配置」）。開いているパネルは閉じず、出現場所の初期値のペインへ移す。閉じていた進捗を開き、最後に見た会話を選ぶ。
 * 2 列の形では、出現場所とペインの大きさを変えない
 */
function resetLayout(layout: LayoutState, api: DockviewApi): void {
  const { panels, form, bodies } = layout.now;
  const ids = panels.places.talk === null ? null : idsOfPath(panels.places.talk);
  const target = (ids === null ? undefined : tabOfTalk(api, ids, bodies.currentOf)) ?? api.activePanel;
  quietly(layout, () => {
    api.exitMaximizedGroup();
    if (form === "desktop") {
      keepHomes(storage, (layout.homes = {}));
      shapeTerminal(layout, api, false);
      keepSizes(storage, (layout.sizes = {}));
      for (const panel of api.panels) {
        const kind = panel.api.component;
        if (isPanelKind(kind) && panel.group.id !== homeNow(layout, kind)) moveToPane([panel], paneIn(layout, api, homeNow(layout, kind)));
      }
      fit(layout, api);
    }
    target?.api.setActive();
  });
  panels.reopen();
  followFocus(layout, target);
}

/** 自分の入口から開く種類のパネルを前に出す。URL は変えない */
function openEntry(layout: LayoutState, api: DockviewApi, kind: EntryKind): void {
  const panel = api.getPanel(kind) ?? api.addPanel({ id: kind, component: kind, title: layout.now.t(PANEL_KINDS[kind].title), inactive: true, position: { referenceGroup: homeIn(layout, api)(kind) } });
  if (!panel.group.api.isVisible) api.exitMaximizedGroup();
  panel.api.setActive();
  // 押した入口（トーストと検索・コマンド）が消えて、元の要素へフォーカスを戻した後に移す
  requestAnimationFrame(() => focusTab(panel));
}

/** 覚えた配置を開き直す。サイドバーのほかにパネルのある配置を開き直せたら真 */
function reopenKept(layout: LayoutState, api: DockviewApi): boolean {
  const { form } = layout.now;
  const kept = keptLayout(storage, form);
  if (kept === null) return false;
  try {
    quietly(layout, () => api.fromJSON(kept));
    for (const group of api.groups) if (isPaneId(group.id)) group.api.setConstraints(paneLimits(group.id, form));
    return api.panels.some((panel) => panel.api.component !== "side");
  } catch {
    return false;
  }
}

/** 開き直したか引き継いだパネルの場所を、枠の覚える場所へ返す */
function restorePlaces(layout: LayoutState, api: DockviewApi): void {
  const progress = api.getPanel("progress");
  const pin = pinOf(progress);
  layout.lastTalk = api.groups.find(holdsTalk) ?? null;
  layout.talkShown = nextTalk(layout, api);
  const details = detailTabs(api, "waiting").map(({ id }) => id as DetailPanelId);
  const runs = [...detailTabs(api, "run"), ...detailTabs(api, "test")].map(({ id, params }) => ({ id: id as TalkDetailId, to: String(params?.["to"]) }));
  layout.now.panels.restore(
    { details, runs, progress: progress?.group.api.isVisible === true, scenarios: api.getPanel("scenarios") !== undefined, pin: pin !== null && isSessionPath(pin) ? pin : null, talk: nextTalk(layout, api) },
    layout.carried === null ? null : { focus: focusedDock(layout.carried) },
  );
}

/** ペインが増えたか減ったら、残りのペインを覚えた大きさへ戻す。覚えた配置を開き直したとき（load）は、その大きさのまま使う */
function watchPanes(layout: LayoutState, api: DockviewApi): void {
  let panes = "";
  api.onDidMutateLayout(({ kind }) => {
    const before = panes;
    panes = api.groups.map(({ id }) => id).sort().join(" ");
    if (kind === "load" || panes === before) return;
    fit(layout, api);
  });
}

/** つまんでいるパネル。タブの列の空きをつまんでいれば、そのペインのすべて */
function draggedPanels(api: DockviewApi, event: DockviewWillDropEvent | DockviewWillShowOverlayLocationEvent): IDockviewPanel[] {
  const { groupId, panelId } = event.getData() ?? {};
  return api.groups.find(({ id }) => id === groupId)?.panels.filter(({ id }) => panelId == null || id === panelId) ?? [];
}

/** 落とした後のターミナルペインと同じ位置と大きさの枠を、名前を書いて出す。Dockview の枠はペインの外へ出られないので、自前の枠に描く（出し入れは ui/styles/panels.css） */
function showTerminalFrame(layout: LayoutState, box: ReturnType<typeof terminalBox>, wide: boolean): void {
  const frame = layout.dropFrame.current!;
  for (const [name, value] of Object.entries(box)) frame.style.setProperty(name, `${value}px`);
  frame.firstElementChild!.textContent = layout.now.t(wide ? "frame.panels.terminalWide" : "frame.panels.terminalNarrow");
  frame.hidden = false;
  layout.root.current!.dataset["dropFrame"] = "true";
}

function hideTerminalFrame(layout: LayoutState): void {
  layout.dropFrame.current!.hidden = true;
  delete layout.root.current!.dataset["dropFrame"];
}

/** 落とせる所だけに枠を出し、隣のペインに入る端へ落としたら、そのペインを出して移す */
function watchDrops(layout: LayoutState, api: DockviewApi): void {
  api.onWillShowOverlay((event) => {
    hideTerminalFrame(layout);
    // 2 列の形では、ペインの中身・サイドバーへのドロップも、重ねる枠を出さず、落としても動かさない
    if (isOverSide(event) || (layout.now.form === "tablet" && !isReorder(event))) return event.preventDefault();
    const pane = event.group?.id ?? "";
    if (event.kind !== "content" || !isPaneId(pane)) return;
    // 落ちるペインの名前を、重ねる枠に書く（ui/styles/panels.css）
    layout.root.current?.style.setProperty("--nd-drop-pane", JSON.stringify(layout.now.t(PANES[paneAt(pane, event.position)].title)));
    const wide = wideAt(pane, event.position);
    if (wide !== undefined) showTerminalFrame(layout, terminalBox(api, { ...wantedSizes(layout), wide }, draggedPanels(api, event)), wide);
  });
  api.onWillDrop((event) => {
    if (isOverSide(event)) return event.preventDefault();
    const pane = event.group?.id ?? "";
    if (event.kind !== "content" || !isPaneId(pane)) return;
    const target = paneAt(pane, event.position);
    if (target === pane) return;
    // 隣のペインに入る端へ落とした。Dockview には分けさせず、名前の付いたペインを出してそこへ移す
    event.preventDefault();
    const dragged = draggedPanels(api, event);
    if (dragged.length === 0) return;
    const wide = wideAt(pane, event.position);
    if (wide !== undefined) shapeTerminal(layout, api, wide);
    moveToPane(dragged, paneIn(layout, api, target));
    // 形だけを替えたときも、つまんだタブを選ぶ
    if (dragged.length === 1) dragged[0]!.api.setActive();
  });
}

/** 人がタブをドラッグか「⋯」で動かしたら、プレビューのタブを固定し、別のペインへ動かしたなら、次に開く場所として覚える */
function watchMoves(layout: LayoutState, api: DockviewApi): void {
  api.onDidMovePanel(({ panel, from }) => {
    if (layout.quiet) return;
    pinTab(panel);
    const { group, api: { component: kind } } = panel;
    if (layout.now.form !== "desktop" || from === group || !isPanelKind(kind) || !isPaneId(group.id)) return;
    keepHomes(storage, (layout.homes = { ...layout.homes, [kind]: group.id }));
  });
}

/** 人が境目で変えたペインの大きさを覚える。窓の大きさで縮んだ大きさは覚えない */
function keepSashSizes(layout: LayoutState, api: DockviewApi): void {
  if (!layout.sashMoved) return;
  const { widths, onSideWidth, form } = layout.now;
  // サイドバーのペインの幅は、サイドバーの幅（side-pane.ts）にも覚える。上限は置かない
  const side = api.getPanel("side")?.group;
  if (side !== undefined && side.api.isVisible && side.width > 0) {
    const width = clampWidth({ min: SIDE_WIDTH.min, max: Number.POSITIVE_INFINITY }, side.width);
    if (width !== widths.session) onSideWidth(width);
  }
  // サブペインの幅とターミナルペインの高さも覚える
  if (form !== "desktop" || api.hasMaximizedGroup()) return;
  const next = { ...layout.sizes, ...sizesOf(api, layout.sizes.wide === true) };
  if (next.sub !== layout.sizes.sub || next.terminal !== layout.sizes.terminal) keepSizes(storage, (layout.sizes = next));
}

/** Dockview の用意ができたら、覚えた配置か初めの配置を開き、知らせを受け始める */
export function bindLayout(layout: LayoutState, api: DockviewApi): void {
  const { dock, form, panels } = layout.now;
  watchPanes(layout, api);
  layout.carried = dock.state.carried?.form === form ? null : dock.state.carried;
  dock.state.carried = null;
  const restored = reopenKept(layout, api);
  quietly(layout, () => {
    if (restored) syncSide(layout, api);
    else place(layout, api);
    if (layout.carried !== null) addCarried(api, form, layout.carried, panels.places, homeIn(layout, api));
    keepOnePreview(api);
    retitle(layout, api);
    if (restored || layout.carried !== null) restorePlaces(layout, api);
  });
  dock.state.api = api;
  reportOpened(dock.state);
  api.onDidAddPanel(() => reportOpened(dock.state));
  reportShown(layout, api);
  api.onDidActivePanelChange(({ panel }) => {
    reportShown(layout, api);
    followFocus(layout, panel);
  });
  api.onDidRemovePanel((panel) => {
    reportOpened(dock.state);
    // 枠ごと外れて Dockview が片付く間は、閉じたのではない
    if (dock.state.api === api && panel.api.component === "document") layout.now.onDocumentClosed(panel.id);
  });
  watchDrops(layout, api);
  watchMoves(layout, api);
  api.onDidLayoutChange(() => {
    reportShown(layout, api);
    // 大きさを測る前（幅 0）の値は覚えない
    if (api.width > 0) keepLayout(storage, form, api.toJSON());
    keepSashSizes(layout, api);
    labelSashes(layout);
  });
}

/** 枠の口に、この配置の動かし方を結び、外れるときに、開いているパネルとフォーカスを次の形へ残す */
export function useDockBinding(layout: LayoutState, ready: boolean): void {
  const { dock, form, bodies } = layout.now;
  dock.state.currentOf = bodies.currentOf;
  dock.state.layout = (api) => resetLayout(layout, api);
  dock.state.openEntry = (api, kind) => openEntry(layout, api, kind);
  dock.state.closeDetail = (api, id) => closeDetail(layout, api, id);
  // トグルを読み終えて Off なら、覚えた配置に残るパネルを外す
  const flags = useContext(FeatureFlagsContext);
  const on = entryKindsOn(flags);
  const isRead = flags.size > 0;
  useEffect(() => {
    const { api } = dock.state;
    if (!ready || api === null) return;
    const off = api.panels.filter(({ id }) => isRead && isEntryKind(id) && !on.includes(id));
    for (const panel of off) quietly(layout, () => hidePanel(api, panel));
    if (dock.state.opening !== null) dock.state.openEntry(api, dock.state.opening);
    dock.state.opening = null;
  }, [ready, isRead, on.join()]);
  useEffect(
    () => () => {
      dock.state.api = null;
      reportOpened(dock.state);
    },
    [dock],
  );
  // Dockview が片付く前で、中のフォーカスも残っている、外れる直前に残す
  useLayoutEffect(
    () => () => {
      const { api } = dock.state;
      if (api === null) return;
      dock.state.carried = carriedFrom(api, form, layout.now.location.key, layout.root.current);
      dock.state.focused = dock.state.carried.focused;
    },
    [dock],
  );
}
