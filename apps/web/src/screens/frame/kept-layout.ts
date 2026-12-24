import type { SerializedDockview } from "dockview-react";
import { isContentKind, isPaneId, isPanelKind, isPanelOf, isSideKind, type LayoutForm, MOVE_PANES, PANEL_KINDS, type PanelHomes, type SideKindId } from "../../ui/panels.ts";
import { clampWidth, SIDE_WIDTH } from "../../ui/side-width.ts";
import { documentUrlOf } from "../documents/document-url.ts";
import type { PaneSizes } from "./panes.ts";
import { movedLayouts, PREVIOUS_VERSION } from "./previous-layout.ts";

// パネルの配置を覚える所（docs/nd-factory/panel-layout.md の「配置を覚える所」）。端末ごとに localStorage に置く。
// サイドバーの開閉と幅と、選んだ中身も同じ値に置く（detail/web-navigation.md の「左ペインの開閉と幅」）。見え方だけの値なので、配置を消すサインアウトでも残し、版が違っても読む。
// 動かした種類の出現場所も、ID を含まない見え方だけの値なので、サインアウトで残す。
// 覚えるのはペインの並び・大きさ・タブの順と、パネルの種類と中身（チャットのタブのセッション・文書のタブの URL）を指す値だけで、タブの題は覚えない（開くたびに今の値を付ける）

type LayoutStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** @internal */
export const PANEL_LAYOUT_KEY = "nd-panel-layout";

/** 覚えた値の形の版。形を変えたら上げる。1 つ前の版だけを近いペインへ移し（previous-layout.ts）、ほかの版の値は捨てて初めの配置にする。2 でチャットのタブ（セッションごと）とページを、3 で会話の横のパネルを進捗・問い合わせ・エディターに、4 でサイドバーとその中身（動かしたセッションの一覧など）を分け、5 で組を 4 つのペインにした @internal */
export const PANEL_LAYOUT_VERSION = 5;

// 配置は形ごとに分けて覚える（「幅ごとの形」）。desktop は 1024 px 以上、tablet は 640〜1023 px の 2 列の形。サイドバーの値はどちらの形でも同じものを使う。
// sizes は、消えているペインを同じ大きさで戻すための、人が決めたサブペインの幅とターミナルペインの高さ。4 つのペインを並べる desktop だけのもの。
// homes は、人が動かした種類の出現場所。動かしていない種類は持たない。これも desktop だけのもの
type KeptParts = Partial<Record<LayoutForm, unknown>> & { side?: KeptSide | undefined; sizes?: unknown; homes?: unknown };

/** サイドバーの開閉・幅（px）・選んだ中身 */
export type KeptSide = { open: boolean; width: number; kind: SideKindId };

/** サイドバーの開閉と幅を前に置いていたキー。新しい所に無い間だけ読み、新しい所に書けたら消す @internal */
export const OLD_SIDE_KEY = "nd-side-pane";

const SIDE_INITIAL: KeptSide = { open: true, width: SIDE_WIDTH.default, kind: "session" };

/** 文書のパネルなら、覚えた URL が R22 の URL で、文書のタブではその文書を指すか。ほかの種類では真 */
function pointsRight(kind: string, id: string, params: { to?: unknown } | undefined): boolean {
  if (kind !== "documents" && kind !== "document") return true;
  const url = typeof params?.to === "string" ? documentUrlOf(params.to) : null;
  return url !== null && (kind === "documents" || url.id === id);
}

/** Dockview の組がどれも、名前の決まったペインか */
const inPanes = (node: unknown): boolean => {
  const { type, data } = node as { type?: unknown; data?: unknown };
  return type === "branch" ? Array.isArray(data) && data.every(inPanes) : isPaneId(String((data as { id?: unknown } | undefined)?.id));
};

/** 覚えた形か。ペインの並びを持ち、パネルがどれも今の種類（サイドバーの中身のほか）でその種類の id を持ち、URL の中身を描くパネル（チャットのタブ・ページ・文書・問い合わせ）を含む */
function isLayout(value: unknown): value is SerializedDockview {
  if (typeof value !== "object" || value === null) return false;
  const { grid, panels } = value as Partial<SerializedDockview>;
  if (typeof grid?.root !== "object" || grid.root === null || typeof panels !== "object" || panels === null || !inPanes(grid.root)) return false;
  const kinds = Object.entries(panels).map(([id, panel]) => {
    const { contentComponent: kind, params } = (panel ?? {}) as { contentComponent?: unknown; params?: { to?: unknown } };
    return typeof kind === "string" && isPanelKind(kind) && !isSideKind(kind) && isPanelOf(kind, id) && pointsRight(kind, id, params) ? kind : null;
  });
  return kinds.every((kind) => kind !== null) && kinds.some((kind) => kind !== null && isContentKind(kind));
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

/** 形ごとの配置と、ペインの大きさと、出現場所。1 つ前の版の値は近いペインへ移し、ほかの版なら空 */
function layoutsOf(kept: Record<string, unknown>): Omit<KeptParts, "side"> {
  if (kept["version"] === PREVIOUS_VERSION) return movedLayouts(kept);
  return kept["version"] === PANEL_LAYOUT_VERSION ? { desktop: kept["desktop"], tablet: kept["tablet"], sizes: kept["sizes"], homes: kept["homes"] } : {};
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
  const layout = layoutsOf(readObject(storage, PANEL_LAYOUT_KEY))[form];
  return isLayout(layout) ? layout : null;
}

/** その形の配置を覚え、ほかの形の配置を残す。タブの題は覚えない */
export function keepLayout(storage: () => LayoutStorage, form: LayoutForm, layout: SerializedDockview): void {
  const panels = Object.fromEntries(Object.entries(layout.panels).map(([id, { title: _title, ...panel }]) => [id, panel]));
  write(storage, { [form]: { ...layout, panels } });
}

/** 覚えたペインの大きさ。無い・読めない欄は持たない（初めの大きさにする） */
export function keptSizes(storage: () => LayoutStorage): PaneSizes {
  const { sub, terminal } = (layoutsOf(readObject(storage, PANEL_LAYOUT_KEY)).sizes ?? {}) as Partial<Record<keyof PaneSizes, unknown>>;
  return { ...(typeof sub === "number" ? { sub } : {}), ...(typeof terminal === "number" ? { terminal } : {}) };
}

/** ペインの大きさを覚える */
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

/** サインアウトで、すべての形の配置とペインの大きさを消す。ID を含まない、サイドバーの開閉・幅・選んだ中身と、出現場所を残す */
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
