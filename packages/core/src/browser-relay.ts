import { type BrowserEvent, type BrowserReply, type BrowserStreamNote, browserStreamNote, type RelayedBrowserRequest } from "@nd-factory/contracts/browser-extension";
import { RELAY_KINDS, type RelayItem } from "./editor-relay.ts";
import { newTokenSecret } from "./ids.ts";

// 手元の Chrome の操作を中継に載せる形（docs/nd-factory/local-browser.md の「中継に載せる形」）。項目の種類は browser（RELAY_KINDS.browser）で、
// 中身は JSON である。頼み・答え・知らせの形は contracts の browser-extension.ts が持つ。フロントと拡張機能でも動くよう node: の組み込みを読まない

/** 知らせ（browserEvent）を載せる番号。頼みには使わず、答えは頼みと同じ番号で返す */
export const BROWSER_EVENT_CHANNEL = 0;

/** 最後の操作からこの長さの間は、操作が続いているとみなす。nd ランタイムの自動の更新と、フロントの新しい版への切り替えが待つ */
export const BROWSER_IN_USE_MS = 2 * 60_000;

/** 中継が途切れてから、同じ接続のままつなぎ直しを試す長さ。過ぎたら切れたとする */
export const BROWSER_RESUME_MS = 2 * 60_000;

/** Chrome の操作か。タブの一覧は、つないだだけでもコンテナの中の口が 1 回頼むので、数えない。使い終わった知らせも数えない */
export const isBrowserOperation = ({ op }: RelayedBrowserRequest): boolean => op !== "tabs" && op !== "finish";

const itemOf = (channel: number, kind: number, body: unknown): RelayItem => ({ channel, kind, data: new TextEncoder().encode(JSON.stringify(body)) });
/** 頼み・答え・知らせを、中継の項目にする */
export const browserItem = (channel: number, body: RelayedBrowserRequest | BrowserReply | BrowserEvent): RelayItem => itemOf(channel, RELAY_KINDS.browser, body);

type Shape<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };

/** 項目の中身を、渡した形（relayedBrowserRequest・browserReply・browserEvent）で読む。種類か形が違えば null */
export const browserBody = <T>(item: RelayItem, shape: Shape<T>): T | null => bodyOf(item, RELAY_KINDS.browser, shape);

function bodyOf<T>(item: RelayItem, kind: number, shape: Shape<T>): T | null {
  if (item.kind !== kind) return null;
  try {
    const read = shape.safeParse(JSON.parse(new TextDecoder().decode(item.data)));
    return read.success ? read.data : null;
  } catch {
    return null;
  }
}

// ---- 途切れをまたぐ流れ。中継の 1 本が切れても、両端が動いていれば、次の 1 本で続きから運ぶ ----

/** 受け取った数を、この件数ごとに相手へ知らせる。知らせるまで、送った側は送り直せるように持ち続ける */
const CONFIRM_EVERY = 32;

const noteOf = (item: RelayItem): BrowserStreamNote | null => bodyOf(item, RELAY_KINDS.browserStream, browserStreamNote);
/** 名乗りなら、相手の流れの ID。ほかの項目は null */
export const browserStreamOf = (item: RelayItem): string | null => noteOf(item)?.stream ?? null;

export type BrowserStream = {
  /** 相手の流れの ID。まだ名乗りを受けていないか、名乗らない前の版なら null で、途切れをまたげない */
  peer(): string | null;
  /** 新しい中継の 1 本で運び、名乗る。返した関数へ、その 1 本に届いた項目を渡す。前の 1 本に遅れて届いた項目は捨てる（相手が送り直す） */
  link(out: (item: RelayItem) => void): (item: RelayItem) => void;
  /** 中継が切れた。次に link を呼ぶまで、送る項目をためる */
  unlink(): void;
  send(item: RelayItem): void;
  /** 途切れたのでなく終わらせることを、相手に知らせる。相手はつなぎ直しを待たない */
  finish(): void;
};

/** 相手のこと。linked は続きを運べる相手とつながった、replaced は別の流れの相手で続けられない、over は相手が終わらせた */
export type BrowserPeerNews = "linked" | "replaced" | "over";

/**
 * 頼み・答え・知らせを、途切れをまたいで 1 回ずつ、送った順に渡す片端。送った項目を、相手が受け取ったと分かるまで持ち、つなぎ直したら受け取られていない分だけを送り直す。
 * 数え直さないので、同じ命令は 2 回渡らない
 */
export function createBrowserStream(onItem: (item: RelayItem) => void, onPeer: (news: BrowserPeerNews) => void = () => undefined): BrowserStream {
  const id = newTokenSecret();
  let peer: string | null = null;
  /** 名乗らない前の版の相手。途切れをまたげないので、送った項目を持たない */
  let isPlain = false;
  let link: ((item: RelayItem) => void) | null = null;
  /** 今の 1 本で、続きを合わせ終えたか。合わせる前に送ると、送り直しと順が入れ替わる */
  let isSynced = false;
  let unconfirmed: RelayItem[] = [];
  let confirmed = 0;
  let received = 0;
  const tell = (note: BrowserStreamNote): void => link?.(itemOf(BROWSER_EVENT_CHANNEL, RELAY_KINDS.browserStream, note));

  const takeNote = ({ stream, over, received: count }: BrowserStreamNote): void => {
    if (over === true) return onPeer("over");
    if (stream !== undefined && peer !== null && stream !== peer) return onPeer("replaced");
    unconfirmed = unconfirmed.slice(Math.max(0, count - confirmed));
    confirmed = Math.max(confirmed, count);
    if (stream === undefined) return;
    peer = stream;
    if (!isSynced) for (const item of unconfirmed) link?.(item);
    isSynced = true;
    onPeer("linked");
  };

  return {
    peer: () => peer,
    link(out) {
      link = out;
      isSynced = peer === null;
      tell({ stream: id, received });
      return (item) => {
        if (link !== out) return;
        const note = noteOf(item);
        if (note !== null) return takeNote(note);
        if (!isSynced) return onPeer("replaced");
        if (peer === null) {
          isPlain = true;
          unconfirmed = [];
        }
        received += 1;
        onItem(item);
        if (!isPlain && received % CONFIRM_EVERY === 0) tell({ received });
      };
    },
    unlink() {
      link = null;
    },
    send(item) {
      if (!isPlain) unconfirmed.push(item);
      if (isSynced) link?.(item);
    },
    finish: () => tell({ over: true, received }),
  };
}
