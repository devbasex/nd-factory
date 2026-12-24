import type { ComponentProps, ReactNode } from "react";
import { DockPanelsContext } from "../../screens/frame/panel-hosts.tsx";
import type { Place } from "../../screens/shared/place.tsx";
import type { SessionIds, SideKindId } from "../panels.ts";
import { FrameBody } from "./frame-body.tsx";

/** サイドバーの作業場所のツリーか検索。talk は今見ている会話、openEditor は、その会話のセッションのエディターのパネルを出す */
type FrameFiles = { kind: Extract<SideKindId, "workspace" | "search">; talk: SessionIds | null; openEditor: () => void };

/** 会話のペインと問い合わせのパネルの中身と題（パネルの配置で描く幅だけで使う） */
export type FrameSessions = {
  // ページのタブに中身を描くルートか。設定のパネルにフォーカスがある間は、前に見ていた中身で決める
  page: boolean;
  // 1 つの会話を描く
  render: (ids: SessionIds) => ReactNode;
  // 「承認待ち・問い合わせ」か会話の無い承認の詳細（R16・R6）を描く
  waiting: (place: Place) => ReactNode;
  // サイドバーに出す承認待ちの一覧を描く
  waitingList: () => ReactNode;
  // サイドバーに出す作業場所のツリーか検索を描く
  files: (props: FrameFiles) => ReactNode;
  // タブの題と入力欄の「（名前）へ送る」に出すセッションの名前を引く
  nameOf: (ids: SessionIds) => string | null;
  // 中継の切り替えでつながる会話の、今の会話を引く
  currentOf: (ids: SessionIds) => SessionIds;
  // 会話のつながりが分かっているか。一覧を初めて読み終えるまでは偽
  linksKnown: boolean;
  // その会話の欄に書きかけが残っているか
  hasDraft: (ids: SessionIds) => boolean;
  // ページのタブの題
  pageTitle: string;
};

/** チャットのタブの中身を描く口。会話の部品は、自分の会話を指す横のパネルの中身を、そのパネルの描き先へ描く */
export const chatBodies = (sessions: FrameSessions | undefined, banner: ReactNode, dockPanels: ComponentProps<typeof DockPanelsContext>["value"]) => ({
  chat: (ids: SessionIds, owner: boolean) => (
    <DockPanelsContext value={dockPanels}>
      <FrameBody owner={owner} banner={banner}>
        {sessions?.render(ids)}
      </FrameBody>
    </DockPanelsContext>
  ),
  nameOf: sessions?.nameOf ?? (() => null),
  currentOf: sessions?.currentOf ?? ((ids: SessionIds) => ids),
  linksKnown: sessions?.linksKnown ?? true,
  hasDraft: sessions?.hasDraft ?? (() => false),
});
