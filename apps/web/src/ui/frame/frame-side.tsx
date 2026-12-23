import type { ReactNode } from "react";
import { useI18n } from "../../i18n/context.ts";
import { HostSlot } from "../../screens/frame/panel-hosts.tsx";
import { Button } from "../button.tsx";
import { PANEL_KINDS, type SideKindId } from "../panels.ts";
import { SideDivider } from "../side-divider.tsx";
import { SIDE_WIDTH } from "../side-width.ts";

export type FrameSideProps = {
  // 左ペイン（セッションの一覧とアカウント欄）
  side: ReactNode;
  // サイドバー（左ペイン）の開閉・幅（px）・選んだ中身。スマートフォンの幅では CSS が使わず、いつも side を出す。パネルの配置では、開いている間だけセッションのパネルを出し、幅は初めの配置の大きさにだけ使う
  sidePane: { open: boolean; width: number; kind: SideKindId; setWidth: (width: number) => void; toggle: () => void; show: (kind: SideKindId) => void };
  // 左端に固定するアクティビティバー。スマートフォンの幅では null
  activity: ReactNode;
};

type FrameSidePanelProps = Pick<FrameSideProps, "sidePane"> & {
  // 今出す中身。別の組へすべて動かしていれば null
  shown: SideKindId | null;
  // セッションの一覧の描き先。別の組へ動かしていれば null
  sessions: HTMLElement | null;
  // 承認待ちの一覧の描き先
  approvals: HTMLElement;
  // 動かした中身を、すべてサイドバーへ戻す
  onReturn: () => void;
  paneled: boolean;
  width: number;
  onDrag: (width: number | null) => void;
};

/** まだ作っていない中身。題は、パネルの配置ではタブが出すので渡さない */
export function SideSoon({ title }: { title?: string }) {
  const { t } = useI18n();
  return (
    <section className="nd-side-soon">
      {title === undefined ? null : <h2>{title}</h2>}
      <p>{t("frame.side.soon")}</p>
    </section>
  );
}

/** 承認待ちの一覧。中身は枠が host へ描く。題は、パネルの配置ではタブが出すので渡さない */
export function SideApprovals({ title, host }: { title?: string; host: HTMLElement }) {
  return (
    <section className="nd-side-approvals">
      {title === undefined ? null : <h2>{title}</h2>}
      <HostSlot host={host} />
    </section>
  );
}

// サイドバー（左ペイン）。選んだ中身を出し、パネルの配置で描かない幅では、右の境目で幅を変える（パネルの配置では、幅は配置の境目で変える）
export function FrameSide({ sidePane, shown, sessions, approvals, onReturn, paneled, width, onDrag }: FrameSidePanelProps) {
  const { t } = useI18n();
  const titled = paneled || shown === null ? {} : { title: t(PANEL_KINDS[shown].title) };
  return (
    <div className="nd-side" id="side" data-kind={shown ?? "empty"}>
      {/* ほかの中身を出している間も、一覧の絞り込みと読んでいた位置を保つよう、CSS で隠すだけにする */}
      {sessions === null ? null : <HostSlot host={sessions} />}
      {shown === null ? (
        <section className="nd-side-soon">
          <p>{t("frame.side.empty")}</p>
          <Button onClick={onReturn}>{t("frame.side.return")}</Button>
        </section>
      ) : shown === "session" ? null : shown === "approvals" ? (
        <SideApprovals {...titled} host={approvals} />
      ) : (
        <SideSoon {...titled} />
      )}
      {paneled ? null : (
        <SideDivider side="left" labelKey="frame.side.resize" controls="side" width={width} range={SIDE_WIDTH} onDrag={onDrag} onWidth={sidePane.setWidth} onReset={() => sidePane.setWidth(SIDE_WIDTH.default)} />
      )}
    </div>
  );
}
