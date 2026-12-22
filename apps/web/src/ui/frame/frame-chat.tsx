import type { ComponentProps, ReactNode } from "react";
import { SidePanelHostContext } from "../../screens/frame/panel-hosts.tsx";
import type { SessionIds } from "../panels.ts";
import { FrameBody } from "./frame-body.tsx";

/** チャットのタブの中身と題（パネルの配置で描く幅だけで使う） */
export type FrameSessions = {
  // 会話の組で見ている会話。会話のほかのルートでは null。設定のパネルにフォーカスがある間は、前に見ていた会話のままにする
  current: SessionIds | null;
  // 1 つの会話を描く
  render: (ids: SessionIds) => ReactNode;
  // タブの題と入力欄の「（名前）へ送る」に出すセッションの名前を引く
  nameOf: (ids: SessionIds) => string | null;
  // ページのタブの題
  pageTitle: string;
};

/** チャットのタブの中身を描く口。補助パネルは、会話の組で見ているチャットのタブだけが出す */
export const chatBodies = (sessions: FrameSessions | undefined, banner: ReactNode, sideSlot: ComponentProps<typeof SidePanelHostContext>["value"]) => ({
  chat: (ids: SessionIds, owner: boolean) => (
    <SidePanelHostContext value={sideSlot}>
      <FrameBody owner={owner} banner={banner}>
        {sessions?.render(ids)}
      </FrameBody>
    </SidePanelHostContext>
  ),
  nameOf: sessions?.nameOf ?? (() => null),
});
