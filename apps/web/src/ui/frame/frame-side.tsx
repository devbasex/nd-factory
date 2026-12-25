import type { ReactNode } from "react";
import { useI18n } from "../../i18n/context.ts";
import { HostSlot } from "../../screens/frame/panel-hosts.tsx";
import { PANEL_KINDS, type SideKindId } from "../panels.ts";
import { SideDivider } from "../side-divider.tsx";
import { SIDE_WIDTH } from "../side-width.ts";

export type FrameSideProps = {
  // サイドバーに出すセッションの一覧
  side: ReactNode;
  // サイドバーの開閉・幅（px）・選んだ中身。スマートフォンの幅では CSS が使わず、いつも side を出す。パネルの配置では、開いている間だけセッションのパネルを出し、幅は初めの配置の大きさにだけ使う
  sidePane: { open: boolean; width: number; kind: SideKindId; setWidth: (width: number) => void; toggle: () => void; show: (kind: SideKindId) => void };
  // 左端に固定するアクティビティバー。スマートフォンの幅では null
  activity: ReactNode;
};

type FrameSidePanelProps = Pick<FrameSideProps, "sidePane"> & {
  // セッションの一覧の描き先
  sessions: HTMLElement;
  // 承認待ちの一覧の描き先
  approvals: HTMLElement;
  // 文書の一覧の描き先
  documents: HTMLElement;
  // 作業場所のツリーか検索。どちらも出していなければ null
  files: ReactNode;
  paneled: boolean;
  width: number;
  onDrag: (width: number | null) => void;
};

/** 作業場所のツリーか検索。題は、パネルの配置では出さず、アクティビティバーの選ばれたアイコンと、読み上げの領域の名前で分かるので渡さない */
function SideFilesSlot({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="nd-side-files">
      {title === undefined ? null : <h2>{title}</h2>}
      {children}
    </section>
  );
}

/** 承認待ちか文書の一覧。中身は枠が host へ描く。題は、パネルの配置では出さず、アクティビティバーの選ばれたアイコンと、読み上げの領域の名前で分かるので渡さない */
function SideList({ title, kind, host }: { title?: string; kind: "approvals" | "documents"; host: HTMLElement }) {
  return (
    <section className={`nd-side-${kind}`}>
      {title === undefined ? null : <h2>{title}</h2>}
      <HostSlot host={host} />
    </section>
  );
}

// サイドバー。選んだ中身を出し、パネルの配置で描かない幅では、右の境目で幅を変える（パネルの配置では、幅は配置の境目で変える）
export function FrameSide({ sidePane, sessions, approvals, documents, files, paneled, width, onDrag }: FrameSidePanelProps) {
  const { t } = useI18n();
  const { kind } = sidePane;
  const titled = paneled ? {} : { title: t(PANEL_KINDS[kind].title) };
  return (
    <div className="nd-side" id="side" data-kind={kind}>
      {/* ほかの中身を出している間も、一覧の絞り込みと読んでいた位置を保つよう、CSS で隠すだけにする */}
      <HostSlot host={sessions} />
      {kind === "session" ? null : kind === "approvals" || kind === "documents" ? (
        <SideList key={kind} {...titled} kind={kind} host={kind === "approvals" ? approvals : documents} />
      ) : (
        <SideFilesSlot {...titled}>{files}</SideFilesSlot>
      )}
      {paneled ? null : (
        <SideDivider side="left" labelKey="frame.side.resize" controls="side" width={width} range={SIDE_WIDTH} onDrag={onDrag} onWidth={sidePane.setWidth} onReset={() => sidePane.setWidth(SIDE_WIDTH.default)} />
      )}
    </div>
  );
}
