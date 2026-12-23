import { useMemo, useState } from "react";
import type { SideKindId } from "../../ui/panels.ts";
import { keepSide, type KeptSide, keptSide } from "./kept-layout.ts";

// サイドバー（左ペイン）の開閉・幅・選んだ中身（docs/nd-factory/detail/web-navigation.md の「左ペインの開閉と幅」）。覚える所は、パネルの配置と同じ値（kept-layout.ts）

export type SidePane = KeptSide & {
  toggle: () => void;
  setWidth: (width: number) => void;
  // その中身を出す。今出している中身なら畳む
  select: (kind: SideKindId) => void;
};

const browserStorage = () => window.localStorage;

export function useSidePane(): SidePane {
  const [pane, setPane] = useState(() => keptSide(browserStorage));
  return useMemo(() => {
    const change = (part: Partial<KeptSide>) => {
      const next = { ...pane, ...part };
      setPane(next);
      keepSide(browserStorage, next);
    };
    return { ...pane, toggle: () => change({ open: !pane.open }), setWidth: (width) => change({ width }), select: (kind) => change({ open: !pane.open || kind !== pane.kind, kind }) };
  }, [pane]);
}
