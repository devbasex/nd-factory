import type { ReactNode } from "react";
import { SideDivider } from "../side-divider.tsx";
import { SIDE_WIDTH } from "../side-width.ts";

export type FrameSideProps = {
  // 左ペイン（セッションの一覧とアカウント欄）
  side: ReactNode;
  // 左ペインの開閉と幅（px）。スマートフォンの幅では CSS が使わない。パネルの配置では、開いている間だけセッションのパネルを出し、幅は初めの配置の大きさにだけ使う
  sidePane: { open: boolean; width: number; setWidth: (width: number) => void; toggle: () => void };
  // 左ペインの上端に置く、開閉する操作。閉じている間は、これだけを本文の左の細い列に残す
  sideControls: ReactNode;
};

type FrameSideState = { paneled: boolean; width: number; onDrag: (width: number | null) => void };

// 左ペイン。上端に開閉する操作を置き、パネルの配置で描かない幅では、右の境目で幅を変える（パネルの配置では、幅は配置の境目で変える）
export function FrameSide({ side, sideControls, sidePane, paneled, width, onDrag }: FrameSideProps & FrameSideState) {
  return (
    <div className="nd-side" id="side">
      <div className="nd-side-controls">{sideControls}</div>
      {side}
      {paneled ? null : (
        <SideDivider side="left" labelKey="frame.side.resize" controls="side" width={width} range={SIDE_WIDTH} onDrag={onDrag} onWidth={sidePane.setWidth} onReset={() => sidePane.setWidth(SIDE_WIDTH.default)} />
      )}
    </div>
  );
}
