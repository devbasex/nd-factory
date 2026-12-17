import { useMemo, useState } from "react";
import { clampWidth, SIDE_WIDTH } from "../../ui/side-width.ts";

// 左ペインの開閉と幅（docs/nd-factory/detail/web-routes.md の「左ペインの開閉と幅」）。
// 端末ごとの見え方だけの値で秘密を含まないので、localStorage に置き、サインアウトでも消さない

type Saved = { open: boolean; width: number };
type PaneStorage = Pick<Storage, "getItem" | "setItem">;

/** @internal */
export const SIDE_PANE_KEY = "nd-side-pane";

const INITIAL: Saved = { open: true, width: SIDE_WIDTH.default };

/** 覚えた開閉と幅。無い・読めない・壊れた値は既定にする @internal */
export function savedSidePane(storage: () => PaneStorage): Saved {
  try {
    const value = JSON.parse(storage().getItem(SIDE_PANE_KEY) ?? "null") as { open?: unknown; width?: unknown } | null;
    return {
      open: typeof value?.open === "boolean" ? value.open : INITIAL.open,
      width: typeof value?.width === "number" ? clampWidth(SIDE_WIDTH, value.width) : INITIAL.width,
    };
  } catch {
    return INITIAL;
  }
}

function save(storage: () => PaneStorage, value: Saved): void {
  try {
    storage().setItem(SIDE_PANE_KEY, JSON.stringify(value));
  } catch {
    // 書けない端末（プライベートの窓など）では、開いている間だけ覚える
  }
}

export type SidePane = Saved & { toggle: () => void; setWidth: (width: number) => void };

const browserStorage = () => window.localStorage;

export function useSidePane(): SidePane {
  const [pane, setPane] = useState(() => savedSidePane(browserStorage));
  return useMemo(() => {
    const change = (part: Partial<Saved>) => {
      const next = { ...pane, ...part };
      setPane(next);
      save(browserStorage, next);
    };
    return { ...pane, toggle: () => change({ open: !pane.open }), setWidth: (width) => change({ width }) };
  }, [pane]);
}
