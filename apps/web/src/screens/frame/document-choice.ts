import { useMemo, useState } from "react";
import { type DocumentUrl, documentUrlOf } from "../documents/document-url.ts";
import { keepDocumentProject, keptDocumentProject } from "./kept-layout.ts";

// サイドバーの文書の一覧で選んだもの（docs/nd-factory/panel-layout-documents.md の「一覧の中身」）。プロジェクトだけを端末に覚え、リポジトリと版は開いている間だけ覚える

export type DocumentChoice = {
  // 一覧に出すプロジェクトの ID。null は、今見ている会話に合わせる
  projectId: string | null;
  // 「リポジトリの文書」の節に出すリポジトリと版の URL。ほかのプロジェクトのものなら使わない（listOf）
  list: string | null;
  // プロジェクトを選ぶ。null で、今見ている会話に合わせる
  pickProject: (projectId: string | null) => void;
  // リポジトリか版を選ぶ
  pickList: (list: string) => void;
  // 文書の一覧を指す URL に、プロジェクトとリポジトリと版を合わせる
  open: (url: DocumentUrl) => void;
};

/** そのプロジェクトの一覧で選んだリポジトリと版の URL。まだ選んでいなければ空（主のリポジトリの、設定のブランチ） */
export const listOf = ({ list }: Pick<DocumentChoice, "list">, projectId: string): string => (list !== null && documentUrlOf(list)?.projectId === projectId ? list : "");

const browserStorage = () => window.localStorage;

export function useDocumentChoice(): DocumentChoice {
  const [projectId, setProjectId] = useState(() => keptDocumentProject(browserStorage));
  const [list, setList] = useState<string | null>(null);
  return useMemo(() => {
    const pickProject = (next: string | null) => {
      setProjectId(next);
      keepDocumentProject(browserStorage, next);
    };
    return {
      projectId,
      list,
      pickProject,
      pickList: setList,
      open(url) {
        pickProject(url.projectId);
        // 共有文書の URL はリポジトリを指さないので、選んだリポジトリと版を変えない
        if (url.list !== null) setList(url.list);
      },
    };
  }, [projectId, list]);
}
