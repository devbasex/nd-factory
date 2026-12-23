import type { SerializedDockview } from "dockview-react";
import { isContentKind, isPanelKind, isPanelOf, isSideKind, type SideKindId } from "../../ui/panels.ts";
import { clampWidth, SIDE_WIDTH } from "../../ui/side-width.ts";
import { documentUrlOf } from "../documents/document-url.ts";

// パネルの配置を覚える所（docs/nd-factory/panel-layout.md の「配置を覚える所」）。端末ごとに localStorage に置く。
// 左ペインの開閉と幅と、選んだ中身も同じ値に置く（detail/web-navigation.md の「左ペインの開閉と幅」）。見え方だけの値なので、配置を消すサインアウトと「初めの配置に戻す」でも残し、版が違っても読む。
// 覚えるのは組の木・割合・タブの順と、パネルの種類と中身（チャットのタブのセッション・文書のタブの URL）を指す値だけで、タブの題は覚えない（開くたびに今の値を付ける）

type LayoutStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** @internal */
export const PANEL_LAYOUT_KEY = "nd-panel-layout";

/** 覚えた値の形の版。形を変えたら上げる。版の違う値は移し替えず、捨てて初めの配置にする。2 でチャットのタブ（セッションごと）とページを、3 で補助パネルを進捗・問い合わせ・エディターに、4 でサイドバーとその中身（動かしたセッションの一覧など）を分けた @internal */
export const PANEL_LAYOUT_VERSION = 4;

// 幅ごとに分けて覚える（「幅ごとの形」）。640〜1023 px の配置は子の Issue 8 で足す
type Kept = { version: typeof PANEL_LAYOUT_VERSION; desktop?: SerializedDockview; side?: KeptSide };

/** サイドバー（左ペイン）の開閉・幅（px）・選んだ中身 */
export type KeptSide = { open: boolean; width: number; kind: SideKindId };

/** 左ペインの開閉と幅を前に置いていたキー。新しい所に無い間だけ読み、新しい所に書けたら消す @internal */
export const OLD_SIDE_KEY = "nd-side-pane";

const SIDE_INITIAL: KeptSide = { open: true, width: SIDE_WIDTH.default, kind: "session" };

/** 文書のパネルなら、覚えた URL が R22 の URL で、文書のタブではその文書を指すか。ほかの種類では真 */
function pointsRight(kind: string, id: string, params: { to?: unknown } | undefined): boolean {
  if (kind !== "documents" && kind !== "document") return true;
  const url = typeof params?.to === "string" ? documentUrlOf(params.to) : null;
  return url !== null && (kind === "documents" || url.id === id);
}

/** 覚えた形か。組の木を持ち、パネルがどれも今の種類でその種類の id を持ち、URL の中身を描くパネル（チャットのタブ・ページ・文書・問い合わせ）を含む */
function isLayout(value: unknown): value is SerializedDockview {
  if (typeof value !== "object" || value === null) return false;
  const { grid, panels } = value as Partial<SerializedDockview>;
  if (typeof grid?.root !== "object" || grid.root === null || typeof panels !== "object" || panels === null) return false;
  const kinds = Object.entries(panels).map(([id, panel]) => {
    const { contentComponent: kind, params } = (panel ?? {}) as { contentComponent?: unknown; params?: { to?: unknown } };
    return typeof kind === "string" && isPanelKind(kind) && isPanelOf(kind, id) && pointsRight(kind, id, params) ? kind : null;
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

/** 今の版で置いた配置。版が違えば undefined */
const desktopOf = (kept: Record<string, unknown>): unknown => (kept["version"] === PANEL_LAYOUT_VERSION ? kept["desktop"] : undefined);

/** 左ペインの開閉・幅・選んだ中身。新しい所に無ければ前のキーの値を引き継ぐ。壊れた欄は既定にし、どちらにも無ければ undefined */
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
function write(storage: () => LayoutStorage, part: Partial<Pick<Kept, "desktop" | "side">>): void {
  const now = readObject(storage, PANEL_LAYOUT_KEY);
  const kept = { version: PANEL_LAYOUT_VERSION, desktop: desktopOf(now), side: sideOf(storage, now), ...part };
  try {
    storage().setItem(PANEL_LAYOUT_KEY, JSON.stringify(kept));
    storage().removeItem(OLD_SIDE_KEY);
  } catch {
    // 書けない端末（プライベートの窓など）では、開いている間だけ覚える
  }
}

/** 覚えた配置。無い・読めない・版が違う値は null（初めの配置にする） */
export function keptLayout(storage: () => LayoutStorage): SerializedDockview | null {
  const desktop = desktopOf(readObject(storage, PANEL_LAYOUT_KEY));
  return isLayout(desktop) ? desktop : null;
}

/** 配置を覚える。タブの題は覚えない */
export function keepLayout(storage: () => LayoutStorage, layout: SerializedDockview): void {
  const panels = Object.fromEntries(Object.entries(layout.panels).map(([id, { title: _title, ...panel }]) => [id, panel]));
  write(storage, { desktop: { ...layout, panels } });
}

/** 覚えた左ペインの開閉・幅・選んだ中身。無い・読めない・壊れた値は、開いた既定の幅のセッションにする */
export const keptSide = (storage: () => LayoutStorage): KeptSide => sideOf(storage, readObject(storage, PANEL_LAYOUT_KEY)) ?? SIDE_INITIAL;

/** 左ペインの開閉・幅・選んだ中身を覚える */
export const keepSide = (storage: () => LayoutStorage, side: KeptSide): void => write(storage, { side });

/** 覚えた配置を消し、左ペインの開閉・幅・選んだ中身だけを残す。「初めの配置に戻す」とサインアウトで呼ぶ */
export function forgetLayout(storage: LayoutStorage): void {
  const side = sideOf(() => storage, readObject(() => storage, PANEL_LAYOUT_KEY));
  try {
    // 書き直しに失敗しても前の人の ID を残さないよう、先に消す
    storage.removeItem(PANEL_LAYOUT_KEY);
  } catch {
    // 読めない端末では、もともと覚えていない
  }
  if (side !== undefined) keepSide(() => storage, side);
}
