import { clampWidth, PANEL_WIDTH } from "../../ui/side-width.ts";

// パネルの配置の前に、進捗などのパネルの幅を端末に置いていたキー（docs/nd-factory/detail/web-panels.md の「会話から開くパネル」）。
// 今の幅は配置とともに覚えるので、読むだけにする

/** @internal */
export const PANEL_WIDTH_KEY = "nd-panel-width";

/** 前に覚えた進捗の幅。無い・読めない・壊れた値は null */
function savedProgressWidth(): number | null {
  try {
    const value = JSON.parse(window.localStorage.getItem(PANEL_WIDTH_KEY) ?? "null") as { progress?: unknown } | null;
    return Number.isFinite(value?.progress) ? (value!.progress as number) : null;
  } catch {
    return null;
  }
}

/** 前に覚えた進捗の幅（px）。覚えていなければ既定の幅。パネルの配置の初めの大きさに引き継ぐ */
export const keptPanelWidth = (): number => clampWidth(PANEL_WIDTH, savedProgressWidth() ?? PANEL_WIDTH.default);
