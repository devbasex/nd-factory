import type { AddGroupOptions, DockviewApi, DockviewGroupPanel, IDockviewPanel, Position, PositionResolverArgs } from "dockview-react";
import { type LayoutForm, type PaneId, paneLimits, type PanelKindId, PANES } from "../../ui/panels.ts";
import { clampWidth } from "../../ui/side-width.ts";

// 4 つのペイン（docs/nd-factory/panel-layout.md の「ペインとパネル」）を、名前（id）を固定した Dockview の組で作る。
// パネルの無いペインは組ごと無くし、開くか動かすときに同じ名前で作り直す。大きさは組と一緒に消えるので、別に覚えた値へ戻す（fitPanes）

/** ターミナルペインの初めの高さの、配置の高さに対する割合 */
const TERMINAL_SHARE = 0.35;

/** 出ているペイン。@internal テストが使う */
export const paneOf = (api: DockviewApi, id: PaneId): DockviewGroupPanel | undefined => api.groups.find((group) => group.id === id);

/** 出ていないペインを作る所。前から順に見て、出ているペインの、その側に置く。どれも出ていなければ配置の端（サイドバーは左、ほかは右）に置く */
type Neighbors = Readonly<Record<PaneId, readonly (readonly [PaneId, "left" | "right" | "top" | "bottom"])[]>>;

/** ターミナルペインがメインペインの下だけの形。サブペインは右端に上から下まで出る */
const NARROW: Neighbors = {
  side: [],
  main: [["terminal", "top"], ["sub", "left"]],
  terminal: [["main", "bottom"], ["sub", "left"]],
  sub: [],
};

/** ターミナルペインを右端まで広げた形。メインペインとサブペインが、その上に並ぶ */
const WIDE: Neighbors = {
  side: [],
  main: [["sub", "left"], ["terminal", "top"]],
  terminal: [["main", "bottom"], ["sub", "bottom"]],
  sub: [["main", "right"], ["terminal", "top"]],
};

const DIRECTIONS = { left: "left", right: "right", top: "above", bottom: "below" } as const;

function neighborOf(api: DockviewApi, id: PaneId, wide: boolean) {
  for (const [pane, position] of (wide ? WIDE : NARROW)[id]) {
    const group = paneOf(api, pane);
    if (group !== undefined) return { group, position };
  }
  return undefined;
}

function placeOf(api: DockviewApi, id: PaneId, wide: boolean): AddGroupOptions {
  const beside = neighborOf(api, id, wide);
  if (beside === undefined) return { direction: id === "side" ? "left" : "right" };
  return { referenceGroup: beside.group, direction: DIRECTIONS[beside.position] };
}

/**
 * 出ているターミナルペインの形を替える。広げるならサブペインをメインペインの横へ、戻すならターミナルペインをメインペインの下へ、組ごと動かすので、中のパネルは作り直さない。
 * サブペインかターミナルペインが出ていなければ、2 つの形の並びは同じなので何もしない
 */
export function reshape(api: DockviewApi, wide: boolean): void {
  if (paneOf(api, "sub") === undefined || paneOf(api, "terminal") === undefined) return;
  const id = wide ? "sub" : "terminal";
  const beside = neighborOf(api, id, wide);
  if (beside !== undefined) paneOf(api, id)!.api.moveTo({ ...beside, skipSetActive: true });
}

/** その形で、パネルを足すペイン。2 列の形では、サイドバーのほかはどれも 1 つのペインにする */
export const paneFor = (wanted: PaneId, form: LayoutForm): PaneId => (form === "tablet" && wanted !== "side" ? "main" : wanted);

/** パネルを足すペイン。出ていなければ作り、最大化したほかのペインの後ろにあれば見せる。wide は、ターミナルペインを右端まで広げた形か */
export function openPane(api: DockviewApi, wanted: PaneId, form: LayoutForm, wide: boolean): DockviewGroupPanel {
  const id = paneFor(wanted, form);
  const open = paneOf(api, id);
  if (open === undefined) {
    const made = api.addGroup({ ...placeOf(api, id, wide), id, constraints: paneLimits(id, form), skipSetActive: true });
    // 1 つのペインの下にしか足せないので、メインペインとサブペインの両方の下には、足した後に広げる
    if (id === "terminal" && wide) reshape(api, true);
    return made;
  }
  if (!open.api.isVisible) api.exitMaximizedGroup();
  return open;
}

/** その種類の出現場所のペインを出して返す口。パネルを足す所は、どの種類もこれだけで決める */
export type OpenHome = (kind: PanelKindId) => DockviewGroupPanel;

/** パネルを別のペインのタブにする。空いたペインは消える */
export function moveToPane(panels: readonly IDockviewPanel[], group: DockviewGroupPanel): void {
  for (const panel of panels) if (panel.group !== group) panel.api.moveTo({ group, position: "center" });
}

/** ペインの、端へ落とすとタブが入るペイン。サブペインは右、ターミナルペインはメインペインとサブペインの下に出る */
const BESIDE: Readonly<Record<PaneId, Partial<Record<Position, PaneId>>>> = {
  side: {},
  main: { right: "sub", bottom: "terminal" },
  terminal: { right: "sub", top: "main" },
  sub: { left: "main", bottom: "terminal" },
};

/** 端とみなす範囲の、ペインの大きさに対する割合 */
const EDGE_SHARE = 0.25;

/** ペイン id の端 edge へ落とすと、隣のペイン pane に入るか。ターミナルペインにはいつも入り、ほかのペインには、出ていなくて、その端の隣に現れるときだけ入る */
function landsBeside(api: DockviewApi, id: PaneId, pane: PaneId, wide: boolean): boolean {
  if (pane === "terminal") return true;
  if (paneOf(api, pane) !== undefined) return false;
  // 広げたターミナルペインの右には何も現れず、上にサブペインがあればメインペインはその左に現れる
  return !(id === "terminal" && wide && (pane === "sub" || paneOf(api, "sub") !== undefined));
}

/** ペイン id の中の位置へ落としたときの行き先。隣のペインに入る端ならその端、ほかはどこでも真ん中（そのペインのタブ）にし、ペインを分けない */
export function dropPosition(api: DockviewApi, id: PaneId, { x, y, width, height }: Pick<PositionResolverArgs, "x" | "y" | "width" | "height">, wide: boolean): Position {
  const depth = { left: x / width, right: 1 - x / width, top: y / height, bottom: 1 - y / height, center: 1 } satisfies Record<Position, number>;
  const near = (Object.entries(BESIDE[id]) as [Position, PaneId][]).filter(([edge, pane]) => depth[edge] <= EDGE_SHARE && landsBeside(api, id, pane, wide)).map(([edge]) => edge);
  return near.sort((a, b) => depth[a] - depth[b])[0] ?? "center";
}

/** dropPosition の位置へ落としたパネルが入るペイン */
export const paneAt = (id: PaneId, position: Position): PaneId => BESIDE[id][position] ?? id;

/** dropPosition の位置へ落とすとターミナルペインの形が決まるなら、右端まで広げた形か。形を替えない位置では undefined */
export const wideAt = (id: PaneId, position: Position): boolean | undefined => (id !== "terminal" && paneAt(id, position) === "terminal" ? id === "sub" : undefined);

/** ペインの覚える大きさ（px）と形。サブペインは幅、ターミナルペインは高さと、右端まで広げた形か。人が変えるまでは持たない */
export type PaneSizes = { sub?: number; terminal?: number; wide?: boolean };

/** 今のペインの大きさ。隣が無く、空いた場所を埋めているペインの大きさは含めない */
export function sizesOf(api: DockviewApi, wide: boolean): PaneSizes {
  const [main, sub, terminal] = [paneOf(api, "main"), paneOf(api, "sub"), paneOf(api, "terminal")];
  const [left, above] = wide ? [main, main ?? sub] : [main ?? terminal, main];
  return {
    ...(sub === undefined || left === undefined ? {} : { sub: Math.round(sub.width) }),
    ...(terminal === undefined || above === undefined ? {} : { terminal: Math.round(terminal.height) }),
  };
}

/** ペインを合わせる大きさと形 */
export type WantedSizes = { side: number; sub: number; terminal: number | undefined; wide: boolean };

/** shown のペインを並べたときの、サイドバーとサブペインの幅とターミナルペインの高さ。隣が無く、場所を埋めるペインの値は持たない。入りきらなければ、サブペインから縮める */
function planSizes(api: DockviewApi, wanted: WantedSizes, shown: ReadonlySet<string>): { side?: number; sub?: number; terminal?: number } {
  const { wide } = wanted;
  const minOf = (id: PaneId) => (shown.has(id) ? (paneOf(api, id)?.minimumWidth ?? PANES[id].minWidth) : 0);
  // 大きさを測る前（0）は、覚えた大きさをそのまま渡す
  const room = (all: number, taken: number) => (all > 0 ? Math.floor(all - taken) : Number.POSITIVE_INFINITY);
  // サブペインの左に並ぶペイン
  const left = wide || shown.has("main") ? "main" : "terminal";
  const beside = Math.max(minOf(left) + minOf("sub"), minOf("terminal"));
  const side = shown.has("side") && beside > 0 ? clampWidth({ min: PANES.side.minWidth, max: room(api.width, beside) }, wanted.side) : undefined;
  const sub = shown.has("sub") && shown.has(left) ? clampWidth({ min: PANES.sub.minWidth, max: room(api.width, (side ?? 0) + minOf(left)) }, wanted.sub) : undefined;
  const above = shown.has("main") || (wide && shown.has("sub"));
  const terminal = shown.has("terminal") && above ? clampWidth({ min: PANES.terminal.minHeight, max: room(api.height, PANES.main.minHeight) }, wanted.terminal ?? api.height * TERMINAL_SHARE) : undefined;
  return { ...(side === undefined ? {} : { side }), ...(sub === undefined ? {} : { sub }), ...(terminal === undefined ? {} : { terminal }) };
}

/**
 * ペインが増えたか減ったか形が替わった後に、サイドバー・サブペイン・ターミナルペインを覚えた大きさへ戻し、残りをメインペインにする。Dockview は、組が増減すると残りの組を同じ大きさに割り直すためである
 */
export function fitPanes(api: DockviewApi, wanted: WantedSizes): void {
  const { side, sub, terminal } = planSizes(api, wanted, new Set(api.groups.map(({ id }) => id)));
  if (side !== undefined) paneOf(api, "side")!.api.setSize({ width: side });
  if (sub !== undefined) paneOf(api, "sub")!.api.setSize({ width: sub });
  if (terminal !== undefined) paneOf(api, "terminal")!.api.setSize({ height: terminal });
}

/** dragged のパネルをターミナルペインへ移し、wanted の形にした後の、ターミナルペインの位置と大きさ（px。配置の左上から）。dragged だけのペインは消える */
export function terminalBox(api: DockviewApi, wanted: WantedSizes, dragged: readonly IDockviewPanel[]): { left: number; top: number; width: number; height: number } {
  const shown = new Set(["terminal", ...api.groups.filter(({ panels }) => panels.some((panel) => !dragged.includes(panel))).map(({ id }) => id)]);
  const { side = 0, sub = 0, terminal: height = api.height } = planSizes(api, wanted, shown);
  return { left: side, top: api.height - height, width: api.width - side - (wanted.wide ? 0 : sub), height };
}
