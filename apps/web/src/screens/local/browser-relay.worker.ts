import { type BrowserEvent, type BrowserReply, relayedBrowserRequest, type RelayedBrowserRequest } from "@nd-factory/contracts/browser-extension";
import { browserBody, browserItem } from "@nd-factory/core/browser-relay";
import { connectRelay, type RelaySocket } from "./relay-socket.ts";

// 手元の Chrome への接続（docs/nd-factory/local-browser.md）の、中継の端になる Web Worker。利用者が操作中のタブを見るとフロントは裏のタブになり、
// ページのタイマーは 1 秒に 1 回に絞られるので、束ねる・送り直す時計を持つ中継の端をここで動かす。操作してよいかは決めない（決めるのは拡張機能だけ）。
// 命令・URL・ページの中身・チケットは、どこにも書かない

/** ページから Worker へ。relay は初めに 1 回だけ送る */
export type RelayWorkerInput = { type: "relay"; relayUrl: string; ticket: string } | { type: "send"; channel: number; body: BrowserReply | BrowserEvent };
/** Worker からページへ。closed の後は何も届かない */
export type RelayWorkerOutput = { type: "request"; channel: number; request: RelayedBrowserRequest } | { type: "closed" };

type WorkerScope = {
  onmessage: ((event: MessageEvent<RelayWorkerInput>) => void) | null;
  postMessage(message: RelayWorkerOutput): void;
};
const scope = globalThis as unknown as WorkerScope;

let relay: RelaySocket | null = null;
const send = (channel: number, body: BrowserReply | BrowserEvent): void => void relay?.ready.then((endpoint) => endpoint.send(browserItem(channel, body)));

scope.onmessage = ({ data }) => {
  if (data.type === "send") return send(data.channel, data.body);
  relay ??= connectRelay({
    relayUrl: data.relayUrl,
    ticket: data.ticket,
    connect: (url, protocols) => new WebSocket(url, protocols),
    onItems: (items) => {
      for (const item of items) {
        const request = browserBody(item, relayedBrowserRequest);
        // 新しい nd ランタイムの、知らない頼み。答えないと、頼んだ側が待ち続ける
        if (request === null) send(item.channel, { ok: false, error: "invalid" });
        else scope.postMessage({ type: "request", channel: item.channel, request });
      }
    },
    onLinked: () => undefined,
    onClosed: () => scope.postMessage({ type: "closed" }),
  });
};
