import { useMemo, useState } from "react";
import { keepSide, type KeptSide, keptSide } from "./kept-layout.ts";

// 左ペインの開閉と幅（docs/nd-factory/detail/web-navigation.md の「左ペインの開閉と幅」）。覚える所は、パネルの配置と同じ値（kept-layout.ts）

export type SidePane = KeptSide & { toggle: () => void; setWidth: (width: number) => void };

const browserStorage = () => window.localStorage;

export function useSidePane(): SidePane {
  const [pane, setPane] = useState(() => keptSide(browserStorage));
  return useMemo(() => {
    const change = (part: Partial<KeptSide>) => {
      const next = { ...pane, ...part };
      setPane(next);
      keepSide(browserStorage, next);
    };
    return { ...pane, toggle: () => change({ open: !pane.open }), setWidth: (width) => change({ width }) };
  }, [pane]);
}
