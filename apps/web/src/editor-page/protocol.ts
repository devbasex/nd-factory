import type { RelayHttpRequestHead } from "@nd-factory/core/editor-relay";
import { newTokenSecret } from "@nd-factory/core/ids";

// エディターのページ（docs/nd-factory/detail/session-editor.md の「エディターのページ」）の 3 つの部品の決まり。
// - 読み込むページ（/index.html と loader.js）: 画面から postMessage でチケットを受け、中継へ 1 本つなぎ、VS Code の画面を枠に開く
// - VS Code の画面（/w/<リンク>/ の下）: frame.js が WebSocket を置き換え、読み込むページの中継に載せる
// - Service Worker（/sw.js）: /w/<リンク>/ の下の HTTP を受け、BroadcastChannel で読み込むページへ渡して中継に載せる
// リンクは読み込むページが 1 つずつ作る乱数で、同じエディターのオリジンで開いた 2 つのエディターを分ける

/** VS Code の画面を置く path の頭。この下の path から `/w/<リンク>` を外したものが、code-server の path になる */
const WORKBENCH_ROOT = "/w/";
const LINK_ID = /^[A-Za-z0-9_-]{43}$/;

/** 画面と読み込むページの間の postMessage の種類 */
export const EDITOR_MESSAGES = {
  /** 読み込むページ → 画面: チケットを受けられる */
  ready: "nd-editor.ready",
  /** 画面 → 読み込むページ: 接続チケット（`{ type, ticket }`） */
  ticket: "nd-editor.ticket",
  /** 読み込むページ → 画面: 中継が切れた。つなぎ直すには新しいチケットを渡す */
  closed: "nd-editor.closed",
} as const;

const TICKET = /^[A-Za-z0-9_-]{43}$/;

/** 新しいリンクの ID（32 バイトの乱数の base64url。ほかのページから当てられない） */
export const newLinkId = (): string => newTokenSecret();

export const linkRoot = (linkId: string): string => `${WORKBENCH_ROOT}${linkId}`;

/** VS Code の画面の path から、リンクと code-server の path（query を含む）を取り出す。VS Code の画面の path でなければ null */
export function workbenchTarget(pathname: string, search: string): { readonly linkId: string; readonly path: string } | null {
  if (!pathname.startsWith(WORKBENCH_ROOT)) return null;
  const rest = pathname.slice(WORKBENCH_ROOT.length);
  const slash = rest.indexOf("/");
  const linkId = slash === -1 ? rest : rest.slice(0, slash);
  if (!LINK_ID.test(linkId)) return null;
  return { linkId, path: `${slash === -1 ? "/" : rest.slice(slash)}${search}` };
}

/**
 * VS Code の画面が開く WebSocket の URL を、code-server の path にする。VS Code は remote authority のホストへつなぐので、
 * ホストは見ずに path と query だけを使う。リンクの頭が付いていれば外す
 */
export function socketPath(url: string, linkId: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;
  const target = workbenchTarget(parsed.pathname, parsed.search);
  if (target !== null) return target.linkId === linkId ? target.path : null;
  return `${parsed.pathname}${parsed.search}`;
}

/** Service Worker と読み込むページの間の BroadcastChannel の名前。リンクごとに分ける */
export const requestChannel = (linkId: string): string => `nd-editor:${linkId}`;

/** Service Worker → 読み込むページ: HTTP の要求 1 つ */
export type RelayedRequest = { readonly type: "request"; readonly id: string; readonly head: RelayHttpRequestHead; readonly body: ArrayBuffer };
/** 読み込むページ → Service Worker: その応答 */
export type RelayedResponse = { readonly type: "response"; readonly id: string; readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: ArrayBuffer };

type MessageLike = { readonly origin: string; readonly source: unknown; readonly data: unknown };

/**
 * 画面から届いた postMessage がチケットなら返す。送り元のオリジンが画面のオリジンで、送り元の窓が親の窓のときだけ受ける。
 * ほかのサイトのページや、枠の中のページが送ったものは捨てる
 */
export function acceptTicket(event: MessageLike, expected: { readonly appOrigin: string; readonly parent: unknown }): string | null {
  if (event.origin !== expected.appOrigin || event.source !== expected.parent || event.source === null) return null;
  const data = event.data;
  if (typeof data !== "object" || data === null) return null;
  const { type, ticket } = data as { type?: unknown; ticket?: unknown };
  return type === EDITOR_MESSAGES.ticket && typeof ticket === "string" && TICKET.test(ticket) ? ticket : null;
}
