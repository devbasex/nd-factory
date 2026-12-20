import type { ColorTheme } from "@nd-factory/contracts/values";

// 配色テーマの明暗（docs/nd-factory/detail/web-foundation.md の「配色テーマ」）。標準（standard）のほかは、themes/<テーマ>.json の色の組を
// 明暗の土台（tokens.json か tokens.dark.json）に重ねる。土台から受けるのは、テーマで変えない IdP のブランドの色だけである。
// フロントのコードと scripts/build-tokens.ts の両方が読むので、ブラウザーと Node の組み込みを読まない

export type ColorScheme = "light" | "dark";

export type ChosenTheme = Exclude<ColorTheme, "standard">;

export const THEME_SCHEMES: Readonly<Record<ChosenTheme, ColorScheme>> = {
  "light-modern": "light",
  "quiet-light": "light",
  "solarized-light": "light",
  "dark-modern": "dark",
  monokai: "dark",
  "solarized-dark": "dark",
};
