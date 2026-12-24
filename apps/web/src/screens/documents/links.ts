import { type ResolvedLink, resolveLink } from "../../ui/document-body.tsx";

// 文書の中のリンクの行き先（docs/nd-factory/detail/documents.md の「Markdown の描き方」）

/** 開いている文書。paths は、同じ版の一覧にある文書 */
export type OpenDocument = { repository: string; commit: string; path: string; paths: ReadonlySet<string> };

export type DocumentLink = ResolvedLink | { kind: "anchor"; hash: string } | { kind: "document"; path: string; hash: string };

/** 文書の中の id の頭。見出しも、文書が書いた id も、フロントの id と重ならないようにする */
export const ID_PREFIX = "user-content-";

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// 開いている文書からの相対のパス。/ で始まればリポジトリの根から。根の外へ出れば null
function repoPathOf(from: string, relative: string): string | null {
  const parts = relative.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of relative.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.join("/");
}

/** GitHub の、同じコミットのファイル */
export function githubFileUrl(open: Pick<OpenDocument, "repository" | "commit">, path: string): string {
  return `https://github.com/${open.repository}/blob/${open.commit}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** リンクの行き先。開いてはならない行き先は null（文字だけを描く） */
export function resolveDocumentLink(href: string, open: OpenDocument, origin: string): DocumentLink | null {
  if (href.startsWith("#")) return { kind: "anchor", hash: decoded(href.slice(1)) };
  // スキームかホストのある行き先
  if (/^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(href)) return resolveLink(href, "app-or-https-confirm", origin);
  const [, target = "", hash = ""] = /^([^?#]*)(?:\?[^#]*)?(?:#(.*))?$/s.exec(href) ?? [];
  const path = target === "" ? null : repoPathOf(open.path, decoded(target));
  if (path === null) return null;
  if (open.paths.has(path)) return { kind: "document", path, hash: decoded(hash) };
  return { kind: "external", href: githubFileUrl(open, path) };
}
