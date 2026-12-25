import type { BrowserEvent, BrowserReply, RelayedBrowserRequest } from "@nd-factory/contracts/browser-extension";
import { RELAY_KINDS, type RelayItem } from "./editor-relay.ts";

// 手元の Chrome の操作を中継に載せる形（docs/nd-factory/local-browser.md の「中継に載せる形」）。項目の種類は browser（RELAY_KINDS.browser）で、
// 中身は JSON である。頼み・答え・知らせの形は contracts の browser-extension.ts が持つ。フロントと拡張機能でも動くよう node: の組み込みを読まない

/** 知らせ（browserEvent）を載せる番号。頼みには使わず、答えは頼みと同じ番号で返す */
export const BROWSER_EVENT_CHANNEL = 0;

/** 最後の操作からこの長さの間は、操作が続いているとみなす。nd ランタイムの自動の更新と、フロントの新しい版への切り替えが待つ */
export const BROWSER_IN_USE_MS = 2 * 60_000;

/** Chrome の操作か。タブの一覧は、つないだだけでもコンテナの中の口が 1 回頼むので、数えない。使い終わった知らせも数えない */
export const isBrowserOperation = ({ op }: RelayedBrowserRequest): boolean => op !== "tabs" && op !== "finish";

/** 頼み・答え・知らせを、中継の項目にする */
export const browserItem = (channel: number, body: RelayedBrowserRequest | BrowserReply | BrowserEvent): RelayItem => ({ channel, kind: RELAY_KINDS.browser, data: new TextEncoder().encode(JSON.stringify(body)) });

type Shape<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };

/** 項目の中身を、渡した形（relayedBrowserRequest・browserReply・browserEvent）で読む。種類か形が違えば null */
export function browserBody<T>(item: RelayItem, shape: Shape<T>): T | null {
  if (item.kind !== RELAY_KINDS.browser) return null;
  try {
    const read = shape.safeParse(JSON.parse(new TextDecoder().decode(item.data)));
    return read.success ? read.data : null;
  } catch {
    return null;
  }
}
