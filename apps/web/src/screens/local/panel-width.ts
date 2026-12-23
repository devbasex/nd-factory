import { useState } from "react";
import { clampWidth, PANEL_WIDTH } from "../../ui/side-width.ts";
import type { PanelKind } from "./side-panel.tsx";

// 補助パネルの幅（docs/nd-factory/detail/web-screens.md の「補助パネル」）。進捗と実行の詳細は細く、承認資料と判断資料とエディターは広く使うので、2 つに分けて覚える。
// 「承認待ち・問い合わせ」の右のパネル（waiting）は、会話の横ではなく一覧の横に並ぶので、別に覚える。
// 端末ごとの見え方だけの値で秘密を含まないので、左ペインの幅と同じく localStorage に置き、サインアウトでも消さない

export type WidthKind = PanelKind | "waiting";
const GROUPS = { queue: "progress", run: "progress", talk: "progress", approval: "material", question: "material", verification: "material", editor: "material", waiting: "waiting" } as const satisfies Record<WidthKind, string>;
type Group = (typeof GROUPS)[WidthKind];
const GROUP_NAMES: readonly Group[] = [...new Set(Object.values(GROUPS))];
// null は既定の幅。既定と、描く幅の下限と上限は ui.css が決める
type Widths = Readonly<Record<Group, number | null>>;

/** @internal */
export const PANEL_WIDTH_KEY = "nd-panel-width";

/** 覚えた幅。無い・読めない・壊れた値は既定にする */
function savedWidths(): Widths {
  try {
    const value = JSON.parse(window.localStorage.getItem(PANEL_WIDTH_KEY) ?? "null") as Record<string, unknown> | null;
    const widthOf = (group: string) => (Number.isFinite(value?.[group]) ? (value![group] as number) : null);
    return Object.fromEntries(GROUP_NAMES.map((group) => [group, widthOf(group)])) as Widths;
  } catch {
    return Object.fromEntries(GROUP_NAMES.map((group) => [group, null])) as Widths;
  }
}

/** 種類の覚えた幅（px）。覚えていなければ既定の幅。パネルの配置の初めの大きさに引き継ぐ */
export const keptPanelWidth = (kind: WidthKind): number => clampWidth(PANEL_WIDTH, savedWidths()[GROUPS[kind]] ?? PANEL_WIDTH.default);

export type PanelWidth = { saved: number | null; save: (width: number | null) => void };

/** 種類ごとの、覚えた幅と覚え方 */
export function usePanelWidth(): (kind: WidthKind) => PanelWidth {
  const [widths, setWidths] = useState(savedWidths);
  return (kind) => ({
    saved: widths[GROUPS[kind]],
    save: (width) => {
      const next = { ...widths, [GROUPS[kind]]: width };
      setWidths(next);
      try {
        window.localStorage.setItem(PANEL_WIDTH_KEY, JSON.stringify(next));
      } catch {
        // 書けない端末（プライベートの窓など）では、開いている間だけ覚える
      }
    },
  });
}
