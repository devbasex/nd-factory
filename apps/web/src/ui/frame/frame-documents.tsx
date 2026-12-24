import type { ReactNode } from "react";
import { PageTitleContext } from "../top-bar.tsx";
import { FrameBody } from "./frame-body.tsx";

/** 文書のパネルの中身（パネルの配置で描く幅だけで使う） */
export type FrameDocuments = {
  // 見ている文書か一覧の URL。ほかのルートでは null。設定のパネルにフォーカスがある間は、前に見ていた文書のままにする
  current: string | null;
  // 1 つの文書を描く
  render: (projectId: string) => ReactNode;
  // 一覧を描く。to はリポジトリの節に出すリポジトリと版の URL、onGone はプロジェクトを見られなくなったときに呼ぶ
  list: (projectId: string, to: string, onGone: () => void) => ReactNode;
};

/** 文書のパネルの中身を描く口。題は、URL が指すタブだけがページの題（h1）になる */
export function documentBodies(documents: FrameDocuments | undefined, banner: ReactNode) {
  const titled = (owner: boolean, content: ReactNode) => (
    <PageTitleContext value={owner}>
      <FrameBody owner={owner} banner={banner}>
        {content}
      </FrameBody>
    </PageTitleContext>
  );
  return {
    document: (projectId: string, owner: boolean) => titled(owner, documents?.render(projectId)),
    documentList: (projectId: string, to: string, owner: boolean, gone: () => void) => titled(owner, documents?.list(projectId, to, gone)),
  };
}
