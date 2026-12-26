import { type ResolvedLink, resolveLink } from "../../ui/document-body.tsx";
import { decoded, isAbsolute, relativeTarget } from "./repo-path.ts";

// 文書の中のリンクの行き先（docs/nd-factory/detail/documents.md の「Markdown の描き方」）

/** 開いている文書。paths は、同じ版の一覧にある文書 */
export type OpenDocument = { repository: string; commit: string; path: string; paths: ReadonlySet<string> };

export type DocumentLink = ResolvedLink | { kind: "anchor"; hash: string } | { kind: "document"; path: string; hash: string };

/** 文書の中の id の頭。見出しも、文書が書いた id も、フロントの id と重ならないようにする */
export const ID_PREFIX = "user-content-";

/** GitHub の、同じコミットのファイル */
export function githubFileUrl(open: Pick<OpenDocument, "repository" | "commit">, path: string): string {
  return `https://github.com/${open.repository}/blob/${open.commit}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** リンクの行き先。開いてはならない行き先は null（文字だけを描く） */
export function resolveDocumentLink(href: string, open: OpenDocument, origin: string): DocumentLink | null {
  if (href.startsWith("#")) return { kind: "anchor", hash: decoded(href.slice(1)) };
  if (isAbsolute(href)) return resolveLink(href, "app-or-https-confirm", origin);
  const target = relativeTarget(open.path, href);
  if (target === null) return null;
  return open.paths.has(target.path) ? { kind: "document", ...target } : { kind: "external", href: githubFileUrl(open, target.path) };
}
