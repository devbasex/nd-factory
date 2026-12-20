import { COLOR_THEMES, type ColorTheme } from "@nd-factory/contracts/values";
import { useSyncExternalStore } from "react";
import { type ColorScheme, THEME_SCHEMES } from "./themes.ts";

// フロントに出している配色テーマと、その明暗を読む 1 つの口（docs/nd-factory/detail/web-foundation.md の「配色テーマ」）。
// 出しているテーマは <html data-theme> が持ち、標準のときは属性を付けない。開いた直後は theme-boot.ts が端末の控えから付け、
// アカウントの設定を読んだら合わせる。端末の控えは見え方だけの値で秘密を含まないので、左ペインの開閉と同じく localStorage に平文で置き、
// サインアウトでも消さない

/** 端末に控える配色テーマのキー。theme-boot.ts も同じ名前を読む @internal */
export const THEME_KEY = "nd-theme";

const ATTRIBUTE = "data-theme";
const DARK_MEDIA = "(prefers-color-scheme: dark)";

type ThemeStorage = Pick<Storage, "setItem">;

const isColorTheme = (value: unknown): value is ColorTheme => (COLOR_THEMES as readonly unknown[]).includes(value);

/** 配色テーマをフロントに出し、端末に控える */
export function showTheme(theme: ColorTheme, root: HTMLElement = document.documentElement, storage: () => ThemeStorage = () => window.localStorage): void {
  if (theme === "standard") root.removeAttribute(ATTRIBUTE);
  else root.setAttribute(ATTRIBUTE, theme);
  try {
    storage().setItem(THEME_KEY, theme);
  } catch {
    // 書けない端末（プライベートの窓など）では、開いている間だけ出す
  }
}

/** フロントに出している配色テーマ @internal */
export function shownTheme(root: HTMLElement = document.documentElement): ColorTheme {
  const value = root.getAttribute(ATTRIBUTE);
  return isColorTheme(value) ? value : "standard";
}

/** 配色テーマの明暗。標準は OS の明暗に従う @internal */
export function schemeOf(theme: ColorTheme, osDark: boolean): ColorScheme {
  return theme === "standard" ? (osDark ? "dark" : "light") : THEME_SCHEMES[theme];
}

function subscribe(listener: () => void): () => void {
  const media = window.matchMedia?.(DARK_MEDIA);
  media?.addEventListener("change", listener);
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: [ATTRIBUTE] });
  return () => {
    media?.removeEventListener("change", listener);
    observer.disconnect();
  };
}

/** フロントに出している配色テーマ。変わったら描き直す */
export function useShownTheme(): ColorTheme {
  return useSyncExternalStore(subscribe, () => shownTheme());
}

/** フロントに出している明暗。選んだテーマが明暗を決め、標準なら OS の設定に従う。変わったら描き直す */
export function useColorScheme(): ColorScheme {
  return useSyncExternalStore(subscribe, () => schemeOf(shownTheme(), window.matchMedia?.(DARK_MEDIA).matches ?? false));
}
