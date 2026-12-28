import { SHARED_DOCUMENTS } from "@nd-factory/contracts/operations";
import { createContext, useContext } from "react";
import { type Location, matchPath, useLocation } from "react-router";
import { documentsPath, routePath } from "../../routes/route-table.ts";

// R22 の URL と文書のパネルの対応（docs/nd-factory/detail/panel-layout.md の「文書のパネル」）

/** R22 の URL。to は URL そのもの（パスから見出しまで） */
export type DocumentUrl = {
  to: string;
  projectId: string;
  // 指す文書のタブの id。版・表示・見出しが違っても、同じ文書なら同じ id。文書を決められない URL（一覧・Pull Request の版だけ・リポジトリを省いた URL）では null
  id: string | null;
  // 文書を指すか（doc か path を持つ）。指さなければ、文書の一覧を開く
  names: boolean;
  // 読んでから開く文書を決める URL か。リポジトリを省いた path は主のリポジトリを読み、Pull Request の版だけの URL はその版の文書を読んで決める
  settles: boolean;
  // 同じリポジトリの同じ版の一覧の URL。共有文書を指す URL では null（一覧の、リポジトリの節の選び方を変えない）
  list: string | null;
};

/** 文書を指す URL */
export type OpenDocumentUrl = DocumentUrl & { id: string };

// 一覧で版を替えて URL の版だけを置き換えたときに、履歴の値に付ける印。フォーカスを一覧に残す
export const KEEP_FOCUS = { keepsFocus: true } as const;
export const keepsFocus = (state: unknown): boolean => (state as Partial<typeof KEEP_FOCUS> | null)?.keepsFocus === true;

export const urlTextOf = ({ pathname, search, hash }: Pick<Location, "pathname" | "search" | "hash">): string => `${pathname}${search}${hash}`;

/** R22 の URL を読む。R22 の URL でなければ null */
export function documentUrlOf(to: string): DocumentUrl | null {
  const [, pathname = "", search = ""] = /^([^?#]*)(?:\?([^#]*))?/.exec(to) ?? [];
  const projectId = matchPath(routePath("R22"), pathname)?.params["projectId"];
  if (projectId === undefined) return null;
  const query = new URLSearchParams(search);
  const [doc, repo, path, ref] = ["doc", "repo", "path", "ref"].map((name) => query.get(name));
  const idOf = (place: Record<string, string>) => `document:${projectId}?${new URLSearchParams(place).toString()}`;
  if (doc != null) return { to, projectId, id: idOf({ doc }), names: true, settles: false, list: null };
  if (repo === SHARED_DOCUMENTS) return { to, projectId, id: null, names: false, settles: false, list: null };
  const list = documentsPath(projectId, { ...(repo == null ? {} : { repo }), ...(ref == null ? {} : { ref }) });
  const names = path != null;
  return { to, projectId, id: repo == null || path == null ? null : idOf({ repo, path }), names, settles: names ? repo == null : ref?.startsWith("pr:") === true, list };
}

/** URL が指す文書のタブがあるか。文書の一覧と、読んでから文書を決める URL では偽 */
export const isDocumentTab = (at: Pick<Location, "pathname" | "search" | "hash">): boolean => (documentUrlOf(urlTextOf(at))?.id ?? null) !== null;

/** 文書の一覧を、URL も履歴も変えずにサイドバーで開く口。to が文書の一覧の URL なら開いて真を返す。サイドバーを出さない幅では null */
export const DocumentListContext = createContext<((to: string) => boolean) | null>(null);

/** 文書のタブの中で、文書の部品が読む値 */
export type DocumentTab = {
  // このタブの文書の URL。ほかのタブへフォーカスを移しても変わらない
  location: Location;
  // 読めた文書の題を、タブの題にする
  named: (title: string) => void;
  // 見つからないか、見る権限が無くなった。URL が指していなければ、タブを配置から外す
  gone: () => void;
};

/** 文書のタブ（640 px 以上のパネルの配置）の中だけで渡す。ほかの幅では null で、ページの URL を読む */
export const DocumentTabContext = createContext<DocumentTab | null>(null);

/** 描く文書の URL。文書のタブではそのタブの URL、ほかではページの URL */
export function useDocumentLocation(): Location {
  const routed = useLocation();
  return useContext(DocumentTabContext)?.location ?? routed;
}
