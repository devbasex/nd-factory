import type { ReactNode } from "react";
import { useI18n } from "../../i18n/context.ts";
import { PANEL_KINDS, type SideKindId } from "../panels.ts";
import { SideDivider } from "../side-divider.tsx";
import { SIDE_WIDTH } from "../side-width.ts";

export type FrameSideProps = {
  // 左ペイン（セッションの一覧とアカウント欄）
  side: ReactNode;
  // サイドバー（左ペイン）の開閉・幅（px）・選んだ中身。スマートフォンの幅では CSS が使わず、いつも side を出す。パネルの配置では、開いている間だけセッションのパネルを出し、幅は初めの配置の大きさにだけ使う
  sidePane: { open: boolean; width: number; kind: SideKindId; setWidth: (width: number) => void; toggle: () => void };
  // 左端に固定するアクティビティバー。スマートフォンの幅では null
  activity: ReactNode;
};

type FrameSideState = { paneled: boolean; width: number; onDrag: (width: number | null) => void };

// サイドバー（左ペイン）。選んだ中身を出し、パネルの配置で描かない幅では、右の境目で幅を変える（パネルの配置では、幅は配置の境目で変える）
export function FrameSide({ side, sidePane, paneled, width, onDrag }: Omit<FrameSideProps, "activity"> & FrameSideState) {
  const { t } = useI18n();
  const { kind } = sidePane;
  return (
    <div className="nd-side" id="side" data-kind={kind}>
      {/* ほかの中身を出している間も、一覧の絞り込みと読んでいた位置を保つよう、CSS で隠すだけにする */}
      {side}
      {kind === "session" ? null : (
        <section className="nd-side-soon">
          {/* パネルの配置では、タブが同じ題を出す */}
          {paneled ? null : <h2>{t(PANEL_KINDS[kind].title)}</h2>}
          <p>{t("frame.side.soon")}</p>
        </section>
      )}
      {paneled ? null : (
        <SideDivider side="left" labelKey="frame.side.resize" controls="side" width={width} range={SIDE_WIDTH} onDrag={onDrag} onWidth={sidePane.setWidth} onReset={() => sidePane.setWidth(SIDE_WIDTH.default)} />
      )}
    </div>
  );
}
