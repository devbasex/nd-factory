import type { SerializedDockview } from "dockview-react";
import { isContentKind, isPaneId, isPanelKind, isPanelOf, isSideKind, type LayoutForm, MOVE_PANES, PANEL_KINDS, type PanelHomes, RETIRED_PANEL_IDS, type SideKindId } from "../../ui/panels.ts";
import { clampWidth, SIDE_WIDTH } from "../../ui/side-width.ts";
import { documentUrlOf } from "../documents/document-url.ts";
import { talkDetailOfUrl } from "./dock-places.ts";
import type { PaneSizes } from "./panes.ts";
import { movedLayouts, PREVIOUS_VERSION } from "./previous-layout.ts";

// パネルの配置を覚える所（docs/nd-factory/panel-layout.md の「配置を覚える所」）。端末ごとに localStorage に置く。
// サイドバーの開閉と幅と、選んだ中身も同じ値に置く（detail/web-navigation.md の「サイドバーの開閉と幅」）。見え方だけの値なので、配置を消すサインアウトでも残し、版が違っても読む。
// 動かした種類の出現場所も、ID を含まない見え方だけの値なので、サインアウトで残す。
// 覚えるのはペインの並び・大きさ・タブの順と、パネルの種類と中身（チャットのタブのセッション・文書と実行の詳細と受け入れテストの詳細のタブの URL）を指す値だけで、タブの題は覚えない（開くたびに今の値を付ける）

type LayoutStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** @internal */
export const PANEL_LAYOUT_KEY = "nd-panel-layout";

/** 覚えた値の形の版。形を変えたら上げる。1 つ前の版だけを近いペインへ移し（previous-layout.ts）、ほかの版の値は捨てて初めの配置にする。2 でチャットのタブ（セッションごと）とページを、3 で会話の横のパネルを進捗・問い合わせ・エディターに、4 でサイドバーとその中身（動かしたセッションの一覧など）を分け、5 で組を 4 つのペインにした @internal */
export const PANEL_LAYOUT_VERSION = 5;

// 配置は形ごとに分けて覚える（「幅ごとの形」）。desktop は 1024 px 以上、tablet は 640〜1023 px の 2 列の形。サイドバーの値はどちらの形でも同じものを使う。
// sizes は、消えているペインを同じ大きさと形で戻すための、人が決めたサブペインの幅と、ターミナルペインの高さと、右端まで広げた形か。形の無い値は、メインペインの下だけの形として読む。4 つのペインを並べる desktop だけのもの。
// homes は、人が動かした種類の出現場所。動かしていない種類は持たない。これも desktop だけのもの。
// documentProject は、文書の一覧で選んだプロジェクトの ID。今見ている会話に合わせている間は null。ID なのでサインアウトで消す
type KeptParts = Partial<Record<LayoutForm, unknown>> & { side?: KeptSide | undefined; sizes?: unknown; homes?: unknown; documentProject?: unknown };

/** サイドバーの開閉・幅（px）・選んだ中身 */
export type KeptSide = { open: boolean; width: number; kind: SideKindId };

/** サイドバーの開閉と幅を前に置いていたキー。新しい所に無い間だけ読み、新しい所に書けたら消す @internal */
export const OLD_SIDE_KEY = "nd-side-pane";

const SIDE_INITIAL: KeptSide = { open: true, width: SIDE_WIDTH.default, kind: "session" };

/** 文書のタブと実行の詳細と受け入れテストの詳細なら、覚えた URL がその文書か実行かテストを指すか。ほかの種類では真 */
function pointsRight(kind: string, id: string, params: { to?: unknown } | undefined): boolean {
  if (kind !== "run" && kind !== "test" && kind !== "document") return true;
  if (typeof params?.to !== "string") return false;
  return kind === "document" ? documentUrlOf(params.to)?.id === id : talkDetailOfUrl(params.to) === id;
}

/** Dockview の組がどれも、名前の決まったペインか */
const inPanes = (node: unknown): boolean => {
  const { type, data } = node as { type?: unknown; data?: unknown };
  return type === "branch" ? Array.isArray(data) && data.every(inPanes) : isPaneId(String((data as { id?: unknown } | undefined)?.id));
};

/** ペインの並びとパネルを持つ値か */
function hasPanes(value: unknown): value is SerializedDockview {
  if (typeof value !== "object" || value === null) return false;
  const { grid, panels } = value as Partial<SerializedDockview>;
  return typeof grid?.root === "object" && grid.root !== null && typeof panels === "object" && panels !== null && inPanes(grid.root);
}

/** 覚えた形か。ペインの並びを持ち、パネルがどれも今の種類（サイドバーの中身のほか）でその種類の id を持ち、URL の中身を描くパネル（チャットのタブ・ページ・文書・承認待ちの詳細・実行の詳細）を含む */
function isLayout(value: unknown): value is SerializedDockview {
  if (!hasPanes(value)) return false;
  const kinds = Object.entries(value.panels).map(([id, panel]) => {
    const { contentComponent: kind, params } = (panel ?? {}) as { contentComponent?: unknown; params?: { to?: unknown } };
    return typeof kind === "string" && isPanelKind(kind) && !isSideKind(kind) && isPanelOf(kind, id) && pointsRight(kind, id, params) ? kind : null;
  });
  return kinds.every((kind) => kind !== null) && kinds.some((kind) => kind !== null && isContentKind(kind));
}

type PaneNode = { type: "leaf"; size: number; data: { id: string; views: string[]; activeView?: string } } | { type: "branch"; size: number; data: PaneNode[] };

/** ペインの並びから、パネル id を外す。空いたペインは無くし、その大きさは隣（サイドバーのほか）へ足す。何も残らなければ null */
function withoutView(node: PaneNode, id: string): PaneNode | null {
  if (node.type === "leaf") {
    const views = (node.data.views ?? []).filter((view) => view !== id);
    if (views.length === 0) return null;
    return { ...node, data: { ...node.data, views, ...(node.data.activeView === id ? { activeView: views[0]! } : {}) } };
  }
  const left = node.data.flatMap((child): PaneNode[] => {
    const rest = withoutView(child, id);
    // 上下か左右に並べたペインの片方だけが残ったら、並べた枠を外す。残った方がまた並べた枠なら、中の並びは node と同じ向きなので、そのまま node に並べる
    if (rest?.type === "branch" && rest.data.length === 1) {
      const [only] = rest.data as [PaneNode];
      return only.type === "branch" ? only.data : [{ ...only, size: rest.size }];
    }
    return rest === null ? [] : [rest];
  });
  if (left.length === 0) return null;
  const freed = node.data.reduce((sum, { size }) => sum + size, 0) - left.reduce((sum, { size }) => sum + size, 0);
  const beside = left.findIndex((child) => child.type === "branch" || child.data.id !== "side");
  return { ...node, data: left.map((child, i) => (i === beside ? { ...child, size: child.size + freed } : child)) };
}

const paneCount = (node: PaneNode): number => (node.type === "leaf" ? 1 : node.data.reduce((sum, child) => sum + paneCount(child), 0));

/** 覚えないパネルか。やめたパネル（RETIRED_PANEL_IDS）と、開いているファイルをメモリにだけ持つエディターと、開き直したときにシェルの無いターミナル */
const isUnkept = (id: string): boolean => RETIRED_PANEL_IDS.includes(id) || isPanelOf("editor", id) || isPanelOf("terminal", id);

/** 配置から、覚えないパネルだけを外し、残りを引き継ぐ（docs/nd-factory/panel-layout.md の「配置を覚える所」）。書くときと、前の版が書いた値を読むときに当てる */
function withoutUnkept(layout: SerializedDockview): SerializedDockview | null {
  const retired = Object.keys(layout.panels).filter(isUnkept);
  if (retired.length === 0) return layout;
  const panels = Object.fromEntries(Object.entries(layout.panels).filter(([id]) => !retired.includes(id)));
  const before = layout.grid.root as unknown as PaneNode;
  const root = retired.reduce<PaneNode | null>((node, id) => (node === null ? null : withoutView(node, id)), before);
  if (root === null) return null;
  const next = { ...layout, panels, grid: { ...layout.grid, root: root as unknown as SerializedDockview["grid"]["root"] } };
  if (paneCount(root) === paneCount(before)) return next;
  // ペインごと無くなったら、選んでいたペインと、並びの中の位置で指す最大化したペインは持ち越さない
  const { activeGroup: _active, ...rest } = next;
  const { maximizedNode: _maximized, ...grid } = next.grid as typeof next.grid & { maximizedNode?: unknown };
  return { ...rest, grid };
}

/** 置いた値の object。無い・読めない・object でない値は空にする */
function readObject(storage: () => LayoutStorage, key: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(storage().getItem(key) ?? "null");
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 形ごとの配置と、ペインの大きさと、出現場所と、文書の一覧で選んだプロジェクト。1 つ前の版の値は近いペインへ移し、ほかの版なら空 */
function layoutsOf(kept: Record<string, unknown>): Omit<KeptParts, "side"> {
  if (kept["version"] === PREVIOUS_VERSION) return movedLayouts(kept);
  return kept["version"] === PANEL_LAYOUT_VERSION ? { desktop: kept["desktop"], tablet: kept["tablet"], sizes: kept["sizes"], homes: kept["homes"], documentProject: kept["documentProject"] } : {};
}

/** サイドバーの開閉・幅・選んだ中身。新しい所に無ければ前のキーの値を引き継ぐ。壊れた欄は既定にし、どちらにも無ければ undefined */
function sideOf(storage: () => LayoutStorage, kept: Record<string, unknown>): KeptSide | undefined {
  const { open, width, kind } = typeof kept["side"] === "object" && kept["side"] !== null ? (kept["side"] as Partial<KeptSide>) : (readObject(storage, OLD_SIDE_KEY) as Partial<KeptSide>);
  if (open === undefined && width === undefined && kind === undefined) return undefined;
  return {
    open: typeof open === "boolean" ? open : SIDE_INITIAL.open,
    width: typeof width === "number" ? clampWidth(SIDE_WIDTH, width) : SIDE_INITIAL.width,
    kind: isSideKind(kind) ? kind : SIDE_INITIAL.kind,
  };
}

/** 値の一部を書き換え、ほかの部分を残す。書けたら前のキーを消す */
function write(storage: () => LayoutStorage, part: KeptParts): void {
  const now = readObject(storage, PANEL_LAYOUT_KEY);
  const kept = { version: PANEL_LAYOUT_VERSION, ...layoutsOf(now), side: sideOf(storage, now), ...part };
  try {
    storage().setItem(PANEL_LAYOUT_KEY, JSON.stringify(kept));
    storage().removeItem(OLD_SIDE_KEY);
  } catch {
    // 書けない端末（プライベートの窓など）では、開いている間だけ覚える
  }
}

/** その形で覚えた配置。無い・読めない・版が違う値は null（初めの配置にする） */
export function keptLayout(storage: () => LayoutStorage, form: LayoutForm): SerializedDockview | null {
  const kept = layoutsOf(readObject(storage, PANEL_LAYOUT_KEY))[form];
  const layout = hasPanes(kept) ? withoutUnkept(kept) : null;
  return isLayout(layout) ? layout : null;
}

/** その形の配置を覚え、ほかの形の配置を残す。タブの題とエディターとターミナルのパネルは覚えない */
export function keepLayout(storage: () => LayoutStorage, form: LayoutForm, now: SerializedDockview): void {
  const layout = withoutUnkept(now);
  if (layout === null) return;
  const panels = Object.fromEntries(Object.entries(layout.panels).map(([id, { title: _title, ...panel }]) => [id, panel]));
  write(storage, { [form]: { ...layout, panels } });
}

/** 覚えたペインの大きさと形。無い・読めない欄は持たない（初めの大きさと形にする） */
export function keptSizes(storage: () => LayoutStorage): PaneSizes {
  const { sub, terminal, wide } = (layoutsOf(readObject(storage, PANEL_LAYOUT_KEY)).sizes ?? {}) as Partial<Record<keyof PaneSizes, unknown>>;
  return { ...(typeof sub === "number" ? { sub } : {}), ...(typeof terminal === "number" ? { terminal } : {}), ...(typeof wide === "boolean" ? { wide } : {}) };
}

/** ペインの大きさと形を覚える */
export const keepSizes = (storage: () => LayoutStorage, sizes: PaneSizes): void => write(storage, { sizes });

/** 動かした種類の、覚えた出現場所。知らない種類・動かせない種類・行き先にならないペインの行は捨てる */
export function keptHomes(storage: () => LayoutStorage): PanelHomes {
  const rows = Object.entries(layoutsOf(readObject(storage, PANEL_LAYOUT_KEY)).homes ?? {});
  return Object.fromEntries(rows.filter(([kind, pane]) => isPanelKind(kind) && PANEL_KINDS[kind].movable && MOVE_PANES.some((id) => id === pane)));
}

/** 動かした種類の出現場所を覚える */
export const keepHomes = (storage: () => LayoutStorage, homes: PanelHomes): void => write(storage, { homes });

/** 覚えたサイドバーの開閉・幅・選んだ中身。無い・読めない・壊れた値は、開いた既定の幅のセッションにする */
export const keptSide = (storage: () => LayoutStorage): KeptSide => sideOf(storage, readObject(storage, PANEL_LAYOUT_KEY)) ?? SIDE_INITIAL;

/** サイドバーの開閉・幅・選んだ中身を覚える */
export const keepSide = (storage: () => LayoutStorage, side: KeptSide): void => write(storage, { side });

/** 文書の一覧で選んだプロジェクトの ID。今見ている会話に合わせるか、読めない値なら null */
export function keptDocumentProject(storage: () => LayoutStorage): string | null {
  const { documentProject } = layoutsOf(readObject(storage, PANEL_LAYOUT_KEY));
  return typeof documentProject === "string" ? documentProject : null;
}

/** 文書の一覧で選んだプロジェクトを覚える */
export const keepDocumentProject = (storage: () => LayoutStorage, documentProject: string | null): void => write(storage, { documentProject });

/** サインアウトで、すべての形の配置とペインの大きさと、文書の一覧で選んだプロジェクトを消す。ID を含まない、サイドバーの開閉・幅・選んだ中身と、出現場所を残す */
export function forgetLayout(storage: LayoutStorage): void {
  const now = readObject(() => storage, PANEL_LAYOUT_KEY);
  const left: KeptParts = { homes: layoutsOf(now).homes, side: sideOf(() => storage, now) };
  try {
    // 書き直しに失敗しても前の人の ID を残さないよう、先に消す
    storage.removeItem(PANEL_LAYOUT_KEY);
  } catch {
    // 読めない端末では、もともと覚えていない
  }
  if (Object.values(left).some((part) => part !== undefined)) write(() => storage, left);
}
