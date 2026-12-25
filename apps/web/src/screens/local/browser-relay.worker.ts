import { type BrowserEvent, type BrowserReply, relayedBrowserRequest, type RelayedBrowserRequest } from "@nd-factory/contracts/browser-extension";
import { browserBody, browserItem, createBrowserStream } from "@nd-factory/core/browser-relay";
import { connectRelay, type RelaySocket } from "./relay-socket.ts";

// 手元の Chrome への接続（docs/nd-factory/local-browser.md）の、中継の端になる Web Worker。利用者が操作中のタブを見るとフロントは裏のタブになり、
// ページのタイマーは 1 秒に 1 回に絞られるので、束ねる・送り直す時計を持つ中継の端をここで動かす。操作してよいかは決めない（決めるのは拡張機能だけ）。
// 命令・URL・ページの中身・チケットは、どこにも書かない

/** ページから Worker へ。relay は、つなぐときと、新しいチケットでつなぎ直すときに送る。end は終わらせる知らせで、相手が中継を切ると closed が返る */
export type RelayWorkerInput = { type: "end" } | { type: "relay"; relayUrl: string; ticket: string } | { type: "send"; channel: number; body: BrowserReply | BrowserEvent };
/** Worker からページへ。linked は、途切れをまたいで続けられる相手とつながった。closed は中継が切れた。replaced は、つなぎ直した相手が前と違い、続けられない */
export type RelayWorkerOutput = { type: "request"; channel: number; request: RelayedBrowserRequest } | { type: "linked" } | { type: "closed" } | { type: "replaced" };

type WorkerScope = {
  onmessage: ((event: MessageEvent<RelayWorkerInput>) => void) | null;
  postMessage(message: RelayWorkerOutput): void;
};
const scope = globalThis as unknown as WorkerScope;

/** 中継が通を運んでいるかを確かめる間隔 */
const PROBE_MS = 15_000;

let relay: RelaySocket | null = null;
const stream = createBrowserStream(
  (item) => {
    const request = browserBody(item, relayedBrowserRequest);
    // 新しい nd ランタイムの、知らない頼み。答えないと、頼んだ側が待ち続ける
    if (request === null) stream.send(browserItem(item.channel, { ok: false, error: "invalid" }));
    else scope.postMessage({ type: "request", channel: item.channel, request });
  },
  (news) => scope.postMessage({ type: news === "over" ? "closed" : news }),
);

function open({ relayUrl, ticket }: Extract<RelayWorkerInput, { type: "relay" }>): void {
  relay?.close();
  const opened = connectRelay({
    relayUrl,
    ticket,
    connect: (url, protocols) => new WebSocket(url, protocols),
    onItems: (items) => items.forEach(receive),
    onLinked: () => undefined,
    onClosed: () => {
      if (relay !== opened) return;
      stream.unlink();
      scope.postMessage({ type: "closed" });
    },
    probeMs: PROBE_MS,
  });
  relay = opened;
  const receive = stream.link((item) => void opened.ready.then((endpoint) => endpoint.send(item)));
}

scope.onmessage = ({ data }) => {
  if (data.type === "relay") open(data);
  else if (data.type === "end") stream.finish();
  else stream.send(browserItem(data.channel, data.body));
};
