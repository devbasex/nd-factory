import type { SerializedDockview } from "dockview-react";
import { isPanelKind, isPanelOf } from "../../ui/panels.ts";

// パネルの配置を覚える所（docs/nd-factory/panel-layout.md の「配置を覚える所」）。端末ごとに localStorage に置き、サインアウトで消す。
// 覚えるのは組の木・割合・タブの順と、パネルの種類と中身（チャットのタブのセッション）を指す ID だけで、タブの題は覚えない（開くたびに今の値を付ける）

type LayoutStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** @internal */
export const PANEL_LAYOUT_KEY = "nd-panel-layout";

/** 覚えた値の形の版。形を変えたら上げる。版の違う値は移し替えず、捨てて初めの配置にする。2 でチャットのタブ（セッションごと）とページを、3 で補助パネルを進捗・問い合わせ・エディターに分けた @internal */
export const PANEL_LAYOUT_VERSION = 3;

// 幅ごとに分けて覚える（「幅ごとの形」）。640〜1023 px の配置は子の Issue 8 で足す
type Kept = { version: typeof PANEL_LAYOUT_VERSION; desktop: SerializedDockview };

/** 覚えた形か。組の木を持ち、パネルがどれも今の種類でその種類の id を持ち、真ん中に出せるもの（チャットのタブ・ページ・問い合わせ）を含む */
function isLayout(value: unknown): value is SerializedDockview {
  if (typeof value !== "object" || value === null) return false;
  const { grid, panels } = value as Partial<SerializedDockview>;
  if (typeof grid?.root !== "object" || grid.root === null || typeof panels !== "object" || panels === null) return false;
  const kinds = Object.entries(panels).map(([id, panel]) => {
    const kind = (panel as { contentComponent?: unknown } | null)?.contentComponent;
    return typeof kind === "string" && isPanelKind(kind) && isPanelOf(kind, id) ? kind : null;
  });
  return kinds.every((kind) => kind !== null) && kinds.some((kind) => kind === "chat" || kind === "page" || kind === "waiting");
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
