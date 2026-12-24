import type { AddGroupOptions, DockviewApi, DockviewGroupPanel, IDockviewPanel, Position, PositionResolverArgs } from "dockview-react";
import { type LayoutForm, type PaneId, paneLimits, type PanelKindId, PANES } from "../../ui/panels.ts";
import { clampWidth } from "../../ui/side-width.ts";

// 4 つのペイン（docs/nd-factory/panel-layout.md の「ペインとパネル」）を、名前（id）を固定した Dockview の組で作る。
// パネルの無いペインは組ごと無くし、開くか動かすときに同じ名前で作り直す。大きさは組と一緒に消えるので、別に覚えた値へ戻す（fitPanes）

/** ターミナルペインの初めの高さの、中央の高さに対する割合 */
const TERMINAL_SHARE = 0.35;

/** 出ているペイン。@internal テストが使う */
export const paneOf = (api: DockviewApi, id: PaneId): DockviewGroupPanel | undefined => api.groups.find((group) => group.id === id);

/** 出ていないペインを作る位置。サイドバーは左端、サブペインは右端に上から下まで、メインペインとターミナルペインはその間の上と下に置く */
function placeOf(api: DockviewApi, id: PaneId): AddGroupOptions {
  if (id === "side") return { direction: "left" };
  if (id === "sub") return { direction: "right" };
  const pair = id === "main" ? "terminal" : "main";
  if (paneOf(api, pair) !== undefined) return { referenceGroup: pair, direction: id === "main" ? "above" : "below" };
  return paneOf(api, "sub") === undefined ? { direction: "right" } : { referenceGroup: "sub", direction: "left" };
}

/** パネルを足すペイン。出ていなければ作り、最大化したほかのペインの後ろにあれば見せる。2 列の形では、サイドバーのほかはどれも 1 つのペインにする */
export function openPane(api: DockviewApi, wanted: PaneId, form: LayoutForm): DockviewGroupPanel {
  const id = form === "tablet" && wanted !== "side" ? "main" : wanted;
  const open = paneOf(api, id);
  if (open === undefined) return api.addGroup({ ...placeOf(api, id), id, constraints: paneLimits(id, form), skipSetActive: true });
  if (!open.api.isVisible) api.exitMaximizedGroup();
  return open;
}

/** その種類の出現場所のペインを出して返す口。パネルを足す所は、どの種類もこれだけで決める */
export type OpenHome = (kind: PanelKindId) => DockviewGroupPanel;

/** パネルを別のペインのタブにする。空いたペインは消える */
export function moveToPane(api: DockviewApi, panels: readonly IDockviewPanel[], id: PaneId): void {
  const group = openPane(api, id, "desktop");
  for (const panel of panels) panel.api.moveTo({ group, position: "center" });
}

/** ペインの、端へ落とすと隣に現れるペイン。サブペインは右、ターミナルペインはメインペインの下に出る */
const BESIDE: Readonly<Record<PaneId, Partial<Record<Position, PaneId>>>> = {
  side: {},
  main: { right: "sub", bottom: "terminal" },
  terminal: { right: "sub", top: "main" },
  sub: { left: "main" },
};

/** 端とみなす範囲の、ペインの大きさに対する割合 */
const EDGE_SHARE = 0.25;

/** ペイン id の中の位置へ落としたときの行き先。まだ出ていないペインの側の端ならその端、ほかはどこでも真ん中（そのペインのタブ）にし、ペインを分けない */
export function dropPosition(api: DockviewApi, id: PaneId, { x, y, width, height }: Pick<PositionResolverArgs, "x" | "y" | "width" | "height">): Position {
  const depth = { left: x / width, right: 1 - x / width, top: y / height, bottom: 1 - y / height, center: 1 } satisfies Record<Position, number>;
  const near = (Object.entries(BESIDE[id]) as [Position, PaneId][]).filter(([edge, pane]) => paneOf(api, pane) === undefined && depth[edge] <= EDGE_SHARE).map(([edge]) => edge);
  return near.sort((a, b) => depth[a] - depth[b])[0] ?? "center";
}

/** dropPosition の位置へ落としたパネルが入るペイン */
export const paneAt = (id: PaneId, position: Position): PaneId => BESIDE[id][position] ?? id;

/** ペインの覚える大きさ（px）。サブペインは幅、ターミナルペインは高さ。人が変えるまでは持たない */
export type PaneSizes = { sub?: number; terminal?: number };

/** 今のペインの大きさ。隣が無く、空いた場所を埋めているペインの大きさは含めない */
export function sizesOf(api: DockviewApi): PaneSizes {
  const [main, sub, terminal] = [paneOf(api, "main"), paneOf(api, "sub"), paneOf(api, "terminal")];
  return {
    ...(sub === undefined || (main ?? terminal) === undefined ? {} : { sub: Math.round(sub.width) }),
    ...(terminal === undefined || main === undefined ? {} : { terminal: Math.round(terminal.height) }),
  };
}

/**
 * ペインが増えたか減った後に、サイドバー・サブペイン・ターミナルペインを覚えた大きさへ戻し、残りをメインペインにする。Dockview は、組が増減すると残りの組を同じ大きさに割り直すためである。
 * 入りきらなければ、サブペインから縮める
 */
export function fitPanes(api: DockviewApi, wanted: { side: number; sub: number; terminal: number | undefined }): void {
  const [side, main, sub, terminal] = [paneOf(api, "side"), paneOf(api, "main"), paneOf(api, "sub"), paneOf(api, "terminal")];
  const center = main ?? terminal;
  // 大きさを測る前（0）は、覚えた大きさをそのまま渡す
  const room = (all: number, taken: number) => (all > 0 ? Math.floor(all - taken) : Number.POSITIVE_INFINITY);
  const beside = (center?.minimumWidth ?? 0) + (sub?.minimumWidth ?? 0);
  if (side !== undefined && beside > 0) side.api.setSize({ width: clampWidth({ min: PANES.side.minWidth, max: room(api.width, beside) }, wanted.side) });
  if (sub !== undefined && center !== undefined) sub.api.setSize({ width: clampWidth({ min: PANES.sub.minWidth, max: room(api.width, (side?.width ?? 0) + center.minimumWidth) }, wanted.sub) });
  if (terminal !== undefined && main !== undefined) {
    terminal.api.setSize({ height: clampWidth({ min: PANES.terminal.minHeight, max: room(api.height, main.minimumHeight) }, wanted.terminal ?? api.height * TERMINAL_SHARE) });
  }
}
