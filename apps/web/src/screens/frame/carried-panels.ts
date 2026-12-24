import type { DockviewApi, DockviewGroupPanel, IDockviewPanel } from "dockview-react";
import { DOCK_KINDS, type DockKind, isPanelKind, type LayoutForm, type PanelKindId } from "../../ui/panels.ts";
import type { DockPlaces } from "./dock-places.ts";
import { openPane, paneOf } from "./panes.ts";

// 幅が 1024 px を跨いで配置の形が替わるときに、開いているパネルを次の形へ引き継ぐ（docs/nd-factory/panel-layout.md の「幅ごとの形」）。
// 次の形は、その形で覚えた配置から始め、前の形で開いていたパネルのうち無いものを足す

type CarriedPanel = { id: string; kind: PanelKindId; title: string | undefined; params: object };

/** 前の形が残した、開いていたパネルとフォーカス。key は、そのときの URL の履歴の値 */
export type CarriedPanels = { form: LayoutForm; key: string; panels: readonly CarriedPanel[]; active: string | null; focused: Element | null };

export const isDockKind = (kind: string): kind is DockKind => DOCK_KINDS.some((dock) => dock === kind);

/** 会話の横のパネルだけのペイン。ほかの横のパネルは、このペインのタブに足す */
export const dockGroup = (api: DockviewApi): DockviewGroupPanel | undefined =>
  DOCK_KINDS.map((kind) => api.getPanel(kind)?.group).find((group) => group?.panels.every((panel) => isDockKind(panel.api.component)) === true);

/** 開いているパネルとフォーカスを残す。サイドバーは、どちらの形でも枠が決めるので残さない */
export function carriedFrom(api: DockviewApi, form: LayoutForm, key: string, root: HTMLElement | null): CarriedPanels {
  const panels = api.panels.flatMap(({ id, title, params, api: { component: kind } }) => (isPanelKind(kind) && kind !== "side" ? [{ id, kind, title, params: params ?? {} }] : []));
  const focused = document.activeElement;
  return { form, key, panels, active: api.activePanel?.id ?? null, focused: root?.contains(focused) === true ? focused : null };
}

/**
 * 1024 px 以上の形で、覚えた配置に無いパネルを足すペイン。サブペインが出ていればそこ、無ければメインペインにする。横のパネルは、横のパネルだけのペインがあればそこにする。
 * この後に外すページがあれば、そのペインが空いて消えないよう、そこへ足す
 */
function carriedPane(api: DockviewApi, kind: PanelKindId, keepsPage: boolean): DockviewGroupPanel {
  const docks = isDockKind(kind) ? dockGroup(api) : undefined;
  const page = keepsPage ? undefined : api.getPanel("page");
  return docks ?? page?.group ?? paneOf(api, "sub") ?? openPane(api, "main", "desktop");
}

/** 前の形で開いていたパネルを足す。restored は、その形で覚えた配置を開き直したか。places は横のパネルが出している場所、keepsPage はページのタブを残すか */
export function addCarried(api: DockviewApi, form: LayoutForm, carried: CarriedPanels, { restored, places, keepsPage }: { restored: boolean; places: DockPlaces; keepsPage: boolean }): void {
  const closed = (kind: PanelKindId) => isDockKind(kind) && places[kind] === null;
  for (const { id, kind, title, params } of carried.panels) {
    const open = api.getPanel(id);
    if (open !== undefined) open.api.updateParameters(params);
    // 覚えた配置が無ければ、横のパネルは初めの配置と同じ所に足す（panel-layout.tsx の addDock）
    else if (!closed(kind) && (restored || !isDockKind(kind))) {
      const group = form === "tablet" ? openPane(api, "main", form) : carriedPane(api, kind, keepsPage);
      api.addPanel({ id, component: kind, title: title ?? id, params, inactive: true, position: { referenceGroup: group } });
    }
  }
  // 2 列の形はペインの並びを持たないので、前の形で閉じたパネルを外し、開いているパネルと揃える
  if (form === "tablet") {
    const open = new Set(carried.panels.filter(({ kind }) => !closed(kind)).map(({ id }) => id));
    for (const panel of api.panels.filter(({ id }) => id !== "side" && id !== "page" && !open.has(id))) api.removePanel(panel);
  }
}

/** 前の形でフォーカスのあったパネルを選ぶ。形が替わる間に URL が替わっていれば、URL に合わせたままにする */
export function selectCarried(api: DockviewApi, carried: CarriedPanels, key: string): IDockviewPanel | undefined {
  const panel = carried.active === null || carried.key !== key ? undefined : api.getPanel(carried.active);
  if (panel !== undefined && !panel.api.isActive) panel.api.setActive();
  return panel;
}

/** フォーカスのあった横のパネル。中身は会話の部品が描き、作り直すと開いたときと同じにフォーカスを受ける（dock-places.ts の carriedPlaces） */
export const focusedDock = ({ active, focused }: CarriedPanels): DockKind | null => (focused !== null && active !== null && isDockKind(active) ? active : null);

/** 前の形の中にあったフォーカスを、同じ要素へ戻す。作り直した中身（会話と文書）では、そのパネルの本文へ移す。本文の欄の無い横のパネルでは、タブへ移す（中身は、描いた後に自分でフォーカスを受ける） */
export function focusCarried(panel: IDockviewPanel, focused: Element | null): void {
  if (focused === null || (document.activeElement !== null && document.activeElement !== document.body)) return;
  const { element } = panel.group;
  const to = focused.isConnected ? focused : (element.querySelector("main") ?? element.querySelector(".dv-tab.dv-active-tab"));
  if (to instanceof HTMLElement) to.focus({ preventScroll: true });
}
