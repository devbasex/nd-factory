import type { SerializedDockview } from "dockview-react";
import { isContentKind, isPanelKind, isPanelOf } from "../../ui/panels.ts";
import { documentUrlOf } from "../documents/document-url.ts";

// パネルの配置を覚える所（docs/nd-factory/panel-layout.md の「配置を覚える所」）。端末ごとに localStorage に置き、サインアウトで消す。
// 覚えるのは組の木・割合・タブの順と、パネルの種類と中身（チャットのタブのセッション・文書のタブの URL）を指す値だけで、タブの題は覚えない（開くたびに今の値を付ける）

type LayoutStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** @internal */
export const PANEL_LAYOUT_KEY = "nd-panel-layout";

/** 覚えた値の形の版。形を変えたら上げる。版の違う値は移し替えず、捨てて初めの配置にする。2 でチャットのタブ（セッションごと）とページを、3 で補助パネルを進捗・問い合わせ・エディターに分けた @internal */
export const PANEL_LAYOUT_VERSION = 3;

// 幅ごとに分けて覚える（「幅ごとの形」）。640〜1023 px の配置は子の Issue 8 で足す
type Kept = { version: typeof PANEL_LAYOUT_VERSION; desktop: SerializedDockview };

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

/** 覚えた配置。無い・読めない・版が違う値は null（初めの配置にする） */
export function keptLayout(storage: () => LayoutStorage): SerializedDockview | null {
  try {
    const value = JSON.parse(storage().getItem(PANEL_LAYOUT_KEY) ?? "null") as Partial<Kept> | null;
    return value?.version === PANEL_LAYOUT_VERSION && isLayout(value.desktop) ? value.desktop : null;
  } catch {
    return null;
  }
}

/** 配置を覚える。タブの題は覚えない */
export function keepLayout(storage: () => LayoutStorage, layout: SerializedDockview): void {
  const panels = Object.fromEntries(Object.entries(layout.panels).map(([id, { title: _title, ...panel }]) => [id, panel]));
  const kept: Kept = { version: PANEL_LAYOUT_VERSION, desktop: { ...layout, panels } };
  try {
    storage().setItem(PANEL_LAYOUT_KEY, JSON.stringify(kept));
  } catch {
    // 書けない端末（プライベートの窓など）では、開いている間だけ覚える
  }
}

/** 覚えた配置を消す。「初めの配置に戻す」とサインアウトで呼ぶ */
export function forgetLayout(storage: Pick<Storage, "removeItem">): void {
  try {
    storage.removeItem(PANEL_LAYOUT_KEY);
  } catch {
    // 読めない端末では、もともと覚えていない
  }
}
