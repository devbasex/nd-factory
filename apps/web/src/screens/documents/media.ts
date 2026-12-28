import { useSyncExternalStore } from "react";

/** スマートフォンの幅（ui/styles/ の 1 段の幅の `max-width: 639px` と同じ） */
export const NARROW_MEDIA = "(max-width: 639px)";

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
