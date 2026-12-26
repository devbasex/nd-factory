// リポジトリの中の相対リンクの指すファイル。文書ビューア・ヘルプ・ヘルプの組み立て（scripts/help-plugin.ts）が使う

export function decoded(text: string): string {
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

/** スキームかホストのある行き先か */
export const isAbsolute = (href: string): boolean => /^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(href);

/** 文書 `from` の中の相対リンクの、リポジトリの根からのパスと見出し。パスが無いか、根の外へ出れば null */
export function relativeTarget(from: string, href: string): { path: string; hash: string } | null {
  const [, target = "", hash = ""] = /^([^?#]*)(?:\?[^#]*)?(?:#(.*))?$/s.exec(href) ?? [];
  const path = target === "" ? null : repoPathOf(from, decoded(target));
  return path === null ? null : { path, hash: decoded(hash) };
}
