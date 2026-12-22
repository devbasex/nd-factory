import { SHARED_DOCUMENTS } from "@nd-factory/contracts/operations";
import { createContext, useContext } from "react";
import { type Location, matchPath, useLocation } from "react-router";
import { documentsPath, routePath } from "../../routes/route-table.ts";

// R22 の URL と文書のパネルの対応（docs/nd-factory/detail/panel-layout.md の「文書のパネル」）

/** R22 の URL。to は URL そのもの（パスから見出しまで） */
export type DocumentUrl = {
  to: string;
  projectId: string;
  // 指す文書のタブの id。版・表示・見出しが違っても、同じ文書なら同じ id。文書を決められない URL（一覧と、リポジトリを省いた URL）では null
  id: string | null;
  // 同じリポジトリの同じ版の一覧の URL。共有文書を指す URL では null（一覧の、リポジトリの節の選び方を変えない）
  list: string | null;
};

export const urlTextOf = ({ pathname, search, hash }: Pick<Location, "pathname" | "search" | "hash">): string => `${pathname}${search}${hash}`;

/** R22 の URL を読む。R22 の URL でなければ null */
export function documentUrlOf(to: string): DocumentUrl | null {
  const [, pathname = "", search = ""] = /^([^?#]*)(?:\?([^#]*))?/.exec(to) ?? [];
  const projectId = matchPath(routePath("R22"), pathname)?.params["projectId"];
  if (projectId === undefined) return null;
  const query = new URLSearchParams(search);
  const [doc, repo, path, ref] = ["doc", "repo", "path", "ref"].map((name) => query.get(name));
  const idOf = (place: Record<string, string>) => `document:${projectId}?${new URLSearchParams(place).toString()}`;
  if (doc != null) return { to, projectId, id: idOf({ doc }), list: null };
  if (repo === SHARED_DOCUMENTS) return { to, projectId, id: null, list: null };
  const list = documentsPath(projectId, { ...(repo == null ? {} : { repo }), ...(ref == null ? {} : { ref }) });
  return { to, projectId, id: repo == null || path == null ? null : idOf({ repo, path }), list };
}

/** 文書のタブの中で、文書の部品が読む値 */
export type DocumentTab = {
  // このタブの文書の URL。ほかのタブへフォーカスを移しても変わらない
  location: Location;
  // 読めた文書の題を、タブの題にする
  named: (title: string) => void;
  // 見つからないか、見る権限が無くなった。URL が指していなければ、タブを配置から外す
  gone: () => void;
};

/** 文書のタブ（1024 px 以上のパネルの配置）の中だけで渡す。ほかの幅では null で、ページの URL を読む */
export const DocumentTabContext = createContext<DocumentTab | null>(null);

/** 描く文書の URL。文書のタブではそのタブの URL、ほかではページの URL */
export function useDocumentLocation(): Location {
  const routed = useLocation();
  return useContext(DocumentTabContext)?.location ?? routed;
}
