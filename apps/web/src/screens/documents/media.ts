import { useSyncExternalStore } from "react";

/** スマートフォンの幅（ui.css の 1 段の幅の `max-width: 639px` と同じ） */
export const NARROW_MEDIA = "(max-width: 639px)";

/** パネルの配置で描く幅（ui.css の 1024 px の区切りと同じ。docs/nd-factory/panel-layout.md の「幅ごとの形」） */
export const PANELS_MEDIA = "(min-width: 1024px)";

/** メディアの条件に今当たるか。変わったら描き直す。matchMedia の無い環境では偽 */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      const media = window.matchMedia?.(query);
      media?.addEventListener("change", listener);
      return () => media?.removeEventListener("change", listener);
    },
    () => window.matchMedia?.(query).matches ?? false,
  );
}
