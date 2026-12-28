import type { SerializedDockview } from "dockview-react";
import { isSideKind, type LayoutForm, type PaneId, RETIRED_PANEL_IDS, sessionOfPanel } from "../../ui/panels.ts";

// 1 つ前の形の版の配置を、近いペインへ移す（docs/nd-factory/panel-layout.md の「前の配置の移し方」）。次に形の版を上げるときに、このファイルごと消す

/** 移す前の形の版。名前の無い組を、上下左右にいくつにも分けられた */
export const PREVIOUS_VERSION = 4;

type Views = { views: string[]; activeView?: string; id: string };
type Node = { type: "leaf"; data: Views; size: number; visible?: boolean } | { type: "branch"; data: Node[]; size: number; visible?: boolean };
type Leaf = Views & { x: number; width: number };

/** 見えている組の、横の位置と幅。across は、子を横に並べるか。閉じたパネルだけを残して見えなくした組は含めない */
function leavesOf(node: Node, across: boolean, x: number, width: number): Leaf[] {
  if (node.visible === false) return [];
  if (node.type === "leaf") return [{ ...node.data, x, width }];
  let left = x;
  return node.data.flatMap((child) => {
    const leaves = leavesOf(child, !across, left, across ? child.size : width);
    if (across && child.visible !== false) left += child.size;
    return leaves;
  });
}

const holdsChat = ({ views }: Views): boolean => views.some((id) => sessionOfPanel(id) !== null);

/** 前の版の配置を、ペインの配置にする。移せなければ undefined（初めの配置にする） */
function toPanes(kept: unknown, form: LayoutForm): { layout: SerializedDockview; sub?: number } | undefined {
  try {
    const { grid, panels, activeGroup } = kept as SerializedDockview;
    const all = leavesOf(grid.root as unknown as Node, (grid.orientation as string) === "HORIZONTAL", 0, grid.width);
    const side = all.find(({ views }) => views.includes("side"));
    // ほかの組へ動かしていたサイドバーの中身と、やめたパネルは外す。中身はサイドバーに出る
    const rest = all.map((leaf) => ({ ...leaf, views: leaf.views.filter((id) => id !== "side" && !RETIRED_PANEL_IDS.includes(id) && !isSideKind(id)) })).filter(({ views }) => views.length > 0);
    if (rest.length === 0) return undefined;
    const talks = rest.filter(holdsChat);
    const main = talks.find(({ id }) => id === activeGroup) ?? talks[0] ?? rest.reduce((left, leaf) => (leaf.x < left.x ? leaf : left));
    const right = form === "tablet" ? [] : rest.filter((leaf) => leaf !== main && leaf.x >= main.x + main.width - 1);
    const center = [main, ...rest.filter((leaf) => leaf !== main && !right.includes(leaf))];
    const paneOf = (id: PaneId, leaves: readonly Leaf[], size: number) => {
      const views = leaves.flatMap((leaf) => leaf.views);
      const shown = (leaves.find((leaf) => leaf.id === activeGroup) ?? leaves[0])?.activeView;
      return { type: "leaf", size, data: { id, views, activeView: shown !== undefined && views.includes(shown) ? shown : views[0]! } };
    };
    const sub = Math.max(0, ...right.map(({ width }) => width));
    const panes = [
      ...(side === undefined ? [] : [paneOf("side", [{ ...side, views: ["side"] }], side.width)]),
      paneOf("main", center, grid.width - (side?.width ?? 0) - sub),
      ...(right.length === 0 ? [] : [paneOf("sub", right, sub)]),
    ];
    const layout = {
      grid: { root: { type: "branch", data: panes, size: grid.height }, width: grid.width, height: grid.height, orientation: "HORIZONTAL" },
      // 下限はペインが持つので、パネルに付けた下限は外す
      panels: Object.fromEntries(panes.flatMap(({ data }) => data.views).map((id) => [id, { ...panels[id], minimumWidth: undefined }])),
      activeGroup: side?.id === activeGroup ? "side" : right.some(({ id }) => id === activeGroup) ? "sub" : "main",
    };
    return { layout: layout as unknown as SerializedDockview, ...(right.length === 0 ? {} : { sub }) };
  } catch {
    return undefined;
  }
}

/** 前の版で置いた値を、今の版の配置とペインの大きさにする */
export function movedLayouts(kept: Record<string, unknown>): { desktop?: SerializedDockview; tablet?: SerializedDockview; sizes?: { sub: number } } {
  const [desktop, tablet] = [toPanes(kept["desktop"], "desktop"), toPanes(kept["tablet"], "tablet")];
  return {
    ...(desktop === undefined ? {} : { desktop: desktop.layout }),
    ...(tablet === undefined ? {} : { tablet: tablet.layout }),
    ...(desktop?.sub === undefined ? {} : { sizes: { sub: desktop.sub } }),
  };
}
