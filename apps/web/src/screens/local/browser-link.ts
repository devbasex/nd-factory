import type { BrowserRequest, ConnectionAnswer } from "@nd-factory/contracts/browser-extension";
import type { BrowserEndReason } from "@nd-factory/contracts/rows/local/browser-connections";
import { BROWSER_EVENT_CHANNEL, BROWSER_IN_USE_MS, isBrowserOperation } from "@nd-factory/core/browser-relay";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { useSyncExternalStore } from "react";
import { askPublicKey, askSignature, talkToExtension, thisOs } from "../../app/browser-extension.ts";
import type { ListRow, OneItem, RouteClient, ScreenIo } from "../../app/operations.ts";
import { holdSwitch, READING_LOCK } from "../../ui/draft.ts";
import { announceWritten } from "../shared/stale-reads.ts";
import { classifyDirect } from "../shared/write.ts";
import type { RelayWorkerInput, RelayWorkerOutput } from "./browser-relay.worker.ts";

// 手元の Chrome への接続（docs/nd-factory/detail/browser-card.md）を、フロントのページに 1 つだけ持つ。
// 中継の端の Worker と拡張機能の間で頼みと答えを運び、操作してよいかは決めない。ほかの会話へ移っても続け、ページを閉じるか読み直すと切れる。
// 命令・URL・ページの中身・チケット・署名は、ログにも端末にも残さない

/** 接続を持てるページのルート。会話（R17）と、接続専用のページ（R29） */
export type ConnectionRoute = "R17" | "R29";
type Client = RouteClient<"R17"> | RouteClient<"R29">;
type ConnectionOp = Extract<Parameters<RouteClient<"R17">["call"]>[0], Parameters<RouteClient<"R29">["call"]>[0]>;
export type BrowserConnection = ListRow<"browser_connections.list">;
type Opened = OneItem<"browser_connections.open">;
type Disconnected = Extract<ConnectionAnswer, { type: "nd-extension:disconnected" }>["reason"];

export type BrowserLink = {
  readonly session_id: BrowserConnection["session_id"];
  readonly connection_id: BrowserConnection["connection_id"];
  /** 拡張機能が範囲を知らせるまでは null */
  readonly scope: { readonly origins: readonly string[]; readonly tabs: number } | null;
  /** 拡張機能へ頼んだか、本人が見送ったオリジン */
  readonly asked: readonly string[];
};

/** 操作があるたびに API を呼ばないよう、期限を延ばす間隔を空ける。期限は 15 分なので、最後の操作から 14 分より早くは切れない */
const EXTEND_EVERY_MS = 60_000;

/** つなぐ先の接続 */
export type ConnectionPlace = Pick<BrowserConnection, "machine_id" | "session_id" | "connection_id">;
type EndReason = Extract<BrowserEndReason, Disconnected | "lost">;
type Live = { link: BrowserLink; ask(origins: readonly string[]): void; end(reason: EndReason): void };
let live: Live | null = null;
/** このページで切れた接続と、その理由。API の一覧に理由が載る前から、終わりにしたのか途中で切れたのかを見分ける */
export type BrowserEnd = ConnectionPlace & { readonly reason: EndReason };
let lastEnd: BrowserEnd | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
function show(next: Live | null): void {
  live = next;
  for (const listener of [...listeners]) listener();
}
const update = (of: Live, change: Partial<BrowserLink>): void => {
  of.link = { ...of.link, ...change };
  if (live === of) show(of);
};

/** このページが持つ接続。無ければ null */
export const useBrowserLink = (): BrowserLink | null => useSyncExternalStore(subscribe, () => live?.link ?? null);

/** このページで最後に切れた接続。無ければ null */
export const useLastEnd = (): BrowserEnd | null => useSyncExternalStore(subscribe, () => lastEnd);

/** 切る。確認は挟まない */
export const disconnectBrowser = (reason: Disconnected): void => live?.end(reason);

/** つないだ後に、AI が後から頼んだオリジンを足す。前に許した分より広ければ、拡張機能が窓で聞く */
export const addOrigins = (origins: readonly string[]): void => live?.ask(origins);
/** 後から頼まれたオリジンを足さない */
export const skipOrigins = (origins: readonly string[]): void => void (live && update(live, { asked: [...live.link.asked, ...origins] }));

/** 読む・書くを 1 件呼び、確定した結果を返す。断られたら ConnectError を投げる */
async function call<T>(client: Client, name: ConnectionOp, item: object): Promise<T> {
  // name は両方のルートにある操作に絞ってある。ルートごとの型の違うクライアントは、そのままでは呼べない
  const reply = await (client as RouteClient<"R17">).call(name, [item as never]);
  const verdict = reply.kind === "aborted" ? null : classifyDirect(reply, false);
  if (verdict?.kind === "confirmed") return verdict.item as T;
  throw new ConnectError(verdict?.kind === "rejected" ? verdict.reason : null);
}

/** つなげなかった。reason は、拡張機能が答えない（no_answer）か、API が断った理由。ほかの失敗は null */
export class ConnectError extends Error {
  override name = "ConnectError";
  readonly reason: string | null;
  constructor(reason: string | null) {
    super("Chrome につなげない");
    this.reason = reason;
  }
}
const answered = async (asking: Promise<string | null>): Promise<string> => {
  const value = await asking;
  if (value === null) throw new ConnectError("no_answer");
  return value;
};

/** この Chrome の登録の ID。登録が無ければ、`nameOf` の名前で登録する */
export async function ownBrowser(client: Client, io: ScreenIo, nameOf: (os: string) => string): Promise<string> {
  const public_key = await answered(askPublicKey());
  const { items } = await call<{ items: readonly ListRow<"local_browsers.list">[] }>(client, "local_browsers.list", {});
  const own = items.find((browser) => browser.public_key === public_key);
  if (own !== undefined) return own.local_browser_id;
  const { os, name } = thisOs();
  const { item } = await call<{ item: ListRow<"local_browsers.list"> }>(client, "local_browsers.create", { name: nameOf(name), os, public_key, idempotency_key: newIdempotencyKey(io.clock) });
  return item.local_browser_id;
}

/** 本人が押したときに、この Chrome とつなぐ。つなぎ終えるのは、拡張機能が範囲を知らせたとき（scope）。つなげなければ ConnectError を投げる */
export async function connectBrowser(client: Client, io: ScreenIo, { machine_id, session_id, connection_id }: ConnectionPlace, nameOf: (os: string) => string): Promise<void> {
  const place = { machine_id, session_id, connection_id };
  const local_browser_id = await ownBrowser(client, io, nameOf);
  // 1 回だけの値は、つなぐたびに替わる。カードが読んだ値は古いことがある
  const { items } = await call<{ items: readonly BrowserConnection[] }>(client, "browser_connections.list", { machine_id, session_id });
  const challenge = items.find((one) => one.connection_id === connection_id)?.challenge;
  if (challenge === undefined) throw new ConnectError(null);
  const signature = await answered(askSignature(connection_id, challenge));
  // 拡張機能が相手にする接続は、同時に 1 つだけ
  live?.end("page");
  const { item } = await call<{ item: Opened }>(client, "browser_connections.open", { ...place, local_browser_id, challenge, signature });
  start(client, io, place, item);
  announceWritten("browser_connections.open");
}

function start(client: Client, io: ScreenIo, place: ConnectionPlace, opened: Opened): void {
  const { session_id, connection_id } = place;
  const worker = new Worker(new URL("./browser-relay.worker.ts", import.meta.url), { type: "module" });
  const toRelay = (message: RelayWorkerInput) => worker.postMessage(message);
  /** 範囲が決まる前に届いた頼み。先に渡すと拡張機能が断り、コンテナの中の口は、本人が許す前につながったと知らせる */
  const early: { channel: number; request: BrowserRequest }[] = [];
  let extendedAt = io.clock.epochMs();
  /** 操作が続いている間だけ持つ、新しい版への切り替えを待たせる印。読み直すと接続が切れる */
  let inUse: { readonly release: () => void; timer: number } | null = null;
  const rest = () => {
    if (inUse === null) return;
    window.clearTimeout(inUse.timer);
    inUse.release();
    inUse = null;
  };
  const operated = () => {
    inUse ??= { release: holdSwitch(READING_LOCK), timer: 0 };
    window.clearTimeout(inUse.timer);
    inUse.timer = window.setTimeout(rest, BROWSER_IN_USE_MS);
  };

  const extend = async () => {
    const now = io.clock.epochMs();
    if (now - extendedAt < EXTEND_EVERY_MS) return;
    extendedAt = now;
    try {
      await call(client, "browser_connections.extend", place);
    } catch (error) {
      // もう切れているか、フィーチャートグルが Off になった。通信の失敗なら、次の操作でもう一度延ばす
      if (error instanceof ConnectError && error.reason !== null) mine.end("lost");
    }
  };
  const pass = ({ channel, request }: { channel: number; request: BrowserRequest }) => {
    extension.send({ type: "nd-extension:command", channel, request });
    if (isBrowserOperation(request)) operated();
    void extend();
  };
  const extension = talkToExtension(connection_id, (answer) => {
    switch (answer.type) {
      case "nd-extension:scope":
        update(mine, { scope: { origins: answer.origins, tabs: answer.tab_count } });
        return early.splice(0).forEach(pass);
      case "nd-extension:reply":
        return toRelay({ type: "send", channel: answer.channel, body: answer.reply });
      case "nd-extension:event":
        return toRelay({ type: "send", channel: BROWSER_EVENT_CHANNEL, body: answer.event });
      case "nd-extension:disconnected":
        return mine.end(answer.reason);
    }
  });
  const mine: Live = {
    link: { session_id, connection_id, scope: null, asked: [] },
    ask(origins) {
      update(mine, { asked: [...mine.link.asked, ...origins] });
      extension.send({ type: "nd-extension:connect", origins: [...origins] });
    },
    end(reason) {
      if (live !== mine) return;
      extension.send({ type: "nd-extension:disconnect" });
      extension.stop();
      worker.terminate();
      rest();
      lastEnd = { ...place, reason };
      show(null);
      // 中継が切れただけなら、API が自分で lost と記録する。ここで理由を書くと、つなぎ直したときに 8 時間を数え直してしまう
      const closing = reason === "lost" ? Promise.resolve() : call(client, "browser_connections.close", { ...place, reason });
      // 知らせが届かなくても、中継が切れたことを API が次のハートビートで片付ける
      void closing.catch(() => undefined).then(() => announceWritten("browser_connections.close"));
    },
  };
  worker.onmessage = ({ data }: MessageEvent<RelayWorkerOutput>) => {
    if (data.type === "closed") return mine.end("lost");
    const { channel, request } = data;
    if (request.op === "finish") return mine.end("page");
    if (mine.link.scope === null) early.push({ channel, request });
    else pass({ channel, request });
  };
  worker.onerror = () => mine.end("failed");
  show(mine);
  toRelay({ type: "relay", relayUrl: opened.relay_url, ticket: opened.ticket });
  mine.ask(opened.origins);
}
