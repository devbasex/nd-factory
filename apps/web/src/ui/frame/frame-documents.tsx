import type { ReactNode } from "react";
import { CurrentTalkContext } from "../../screens/documents/attach-target.ts";
import type { OpenDocumentUrl } from "../../screens/documents/document-url.ts";
import type { DocumentChoice } from "../../screens/frame/document-choice.ts";
import type { SessionIds } from "../panels.ts";
import { PageTitleContext } from "../top-bar.tsx";
import { FrameBody } from "./frame-body.tsx";

/** サイドバーの文書の一覧に渡す値。talk は今見ている会話、seen は最後に見た文書（閉じたら null）、onVersion は印の付いた文書を選んだ版の URL に替える */
type DocumentListProps = { talk: SessionIds | null; seen: OpenDocumentUrl | null; onVersion: (to: string) => void };

/** 文書のタブと、サイドバーの文書の一覧（パネルの配置で描く幅だけで使う） */
export type FrameDocuments = {
  // 見ている文書か、文書の一覧の URL。ほかのルートでは null。設定のパネルにフォーカスがある間は、前に見ていた文書のままにする
  current: string | null;
  // 文書の一覧で選んだもの
  choice: Pick<DocumentChoice, "open">;
  // 1 つの文書を描く
  render: (projectId: string) => ReactNode;
  // サイドバーの一覧を描く
  list: (props: DocumentListProps) => ReactNode;
};

/** 文書のタブの中身を描く口。talk は今見ている会話。題は、URL が指すタブだけがページの題（h1）になる */
export function documentBodies(documents: FrameDocuments | undefined, banner: ReactNode, talk: SessionIds | null) {
  return {
    document: (projectId: string, owner: boolean) => (
      <PageTitleContext value={owner}>
        <FrameBody owner={owner} banner={banner}>
          <CurrentTalkContext value={talk}>{documents?.render(projectId)}</CurrentTalkContext>
        </FrameBody>
      </PageTitleContext>
    ),
  };
}
