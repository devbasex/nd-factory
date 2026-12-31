import { sha256 } from "@nd-factory/contracts/sha256";

// 渡す中身の要約値（issues/3476/design.md の「渡してよい印」）。フロントは見せた版から、コマンドは外へ書く版から同じ値を取り、印と照らす

/** path は、移行の記録のフォルダの中のパス（files/docs/requirements.md など） */
export type HandedFile = { readonly path: string; readonly bytes: Uint8Array };

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** ファイルごとの中身の SHA-256 とパスを、パスの順に並べて取った SHA-256。渡す順によらない */
export function contentDigest(files: readonly HandedFile[]): string {
  const lines = [...files].sort((a, b) => (a.path < b.path ? -1 : 1)).map(({ path, bytes }) => `${hexOf(sha256(bytes))} ${path}\n`);
  return hexOf(sha256(new TextEncoder().encode(lines.join(""))));
}
