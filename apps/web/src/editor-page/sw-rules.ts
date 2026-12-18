import type { RelayHttpRequestHead } from "@nd-factory/core/editor-relay";
import { editorWorkbenchCsp } from "@nd-factory/contracts/web-config";
import type { HttpReply } from "./link.ts";
import { linkRoot } from "./protocol.ts";

// エディターのページの Service Worker の決まり（docs/nd-factory/detail/session-editor.md の「エディターのページ」）。
// VS Code の画面の HTTP（画面の HTML・静的なファイル・拡張機能の資源の vscode-remote-resource）を中継に載せる要求に直し、
// nd ランタイムが運んだ code-server の応答を、ブラウザーへ返す応答に直す

/** VS Code の画面のスクリプトの置き換え（frame.js）を差し込む印。code-server の HTML の head の先頭に置き、VS Code より先に動かす */
const FRAME_SCRIPT = '<script src="/frame.js"></script>';

/** 中継へ渡さないヘッダー。Cookie と Origin は nd ランタイムも落とすが、ここでも送らない */
const DROPPED_REQUEST_HEADERS = new Set(["cookie", "origin", "referer", "service-worker", "upgrade-insecure-requests"]);
/** ブラウザーへ返さないヘッダー。中身は開いた形で運ぶので、長さと符号化の頭は付け直す */
const DROPPED_RESPONSE_HEADERS = new Set(["set-cookie", "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]);
/** 中身を持たない応答の状態 */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
/** code-server の版ごとの静的なファイル（stable-<コミット>/static/ の下）。版が変わると path が変わるので、保存して使い回す */
const STATIC_PATH = /^\/stable-([0-9a-f]{40})\/static\//;

export const STATIC_CACHE_PREFIX = "nd-editor-static-";

/** 保存してよい静的なファイルなら、保存の器の名前（版ごと）を返す */
export function staticCacheName(method: string, path: string): string | null {
  const match = method === "GET" ? STATIC_PATH.exec(path) : null;
  return match === null ? null : `${STATIC_CACHE_PREFIX}${match[1] ?? ""}`;
}

/** ブラウザーの要求を、中継で送る HTTP の頭にする */
export function relayHead(method: string, path: string, headers: Iterable<[string, string]>): RelayHttpRequestHead {
  const out: Record<string, string> = {};
  for (const [name, value] of headers) if (!DROPPED_REQUEST_HEADERS.has(name.toLowerCase())) out[name.toLowerCase()] = value;
  return { method, path, headers: out };
}

/** code-server が返した移し先（`localhost` の上の path）を、このリンクの下の URL にする。ほかのホストへの移しは返さない */
function redirectLocation(location: string, path: string, linkId: string, origin: string): string | null {
  let target: URL;
  try {
    target = new URL(location, new URL(path, "http://localhost"));
  } catch {
    return null;
  }
  if (target.host !== "localhost") return null;
  return `${origin}${linkRoot(linkId)}${target.pathname}${target.search}${target.hash}`;
}

/** HTML の head の先頭に、WebSocket の置き換えを差し込む */
function injectFrameScript(html: string): string {
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head === null) return `${FRAME_SCRIPT}${html}`;
  const at = head.index + head[0].length;
  return `${html.slice(0, at)}${FRAME_SCRIPT}${html.slice(at)}`;
}

export type ResponseParts = { readonly status: number; readonly headers: Headers; readonly body: Uint8Array | string | null };

/**
 * nd ランタイムが運んだ応答を、ブラウザーへ返す形にする。HTML には WebSocket の置き換えを差し込み、エディターの CSP を重ねる。
 * 移し先はこのリンクの下へ直す
 */
export function browserResponse(reply: HttpReply, target: { readonly path: string; readonly linkId: string }, origin: string, appOrigin: string): ResponseParts {
  const status = reply.status >= 200 && reply.status <= 599 ? reply.status : 502;
  const headers = new Headers();
  for (const [name, value] of Object.entries(reply.headers)) if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) headers.set(name, value);
  headers.append("content-security-policy", editorWorkbenchCsp(appOrigin));
  headers.set("referrer-policy", "no-referrer");
  const location = headers.get("location");
  if (location !== null) {
    const moved = redirectLocation(location, target.path, target.linkId, origin);
    if (moved === null) headers.delete("location");
    else headers.set("location", moved);
  }
  if (NULL_BODY.has(status)) return { status, headers, body: null };
  if ((headers.get("content-type") ?? "").toLowerCase().includes("text/html")) return { status, headers, body: injectFrameScript(new TextDecoder().decode(reply.body)) };
  return { status, headers, body: reply.body };
}
