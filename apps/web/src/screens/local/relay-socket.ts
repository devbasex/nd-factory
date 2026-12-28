import { createRelayEndpoint, EDITOR_PROTOCOL, EDITOR_TICKET_PROTOCOL_PREFIX, type RelayEndpoint, type RelayItem } from "@nd-factory/core/editor-relay";

// フロントから中継へ直につなぐ 1 本（docs/nd-factory/detail/session-editor.md の「中継の運び方」）。エディターのパネルと、手元の Chrome の Worker が使う。
// チケットを Sec-WebSocket-Protocol に載せてつなぎ、nd ランタイムと鍵を交わす。中身は暗号文だけが中継を通る

export type RelaySocketOptions = {
  readonly relayUrl: string;
  readonly ticket: string;
  readonly connect: (url: string, protocols: string[]) => WebSocket;
  readonly onItems: (items: RelayItem[]) => void;
  /** 中継へつながった */
  readonly onLinked: () => void;
  /** 中継が切れた（自分で閉じたときは呼ばない） */
  readonly onClosed: () => void;
  /** この間隔で中身の無い通を送り、相手から何も届かない間が続けば、切れたとみなす。省くと、WebSocket が閉じるまで待つ */
  readonly probeMs?: number;
  /** 今、probeMs の通を送るか。省くといつも送る */
  readonly probeWhen?: () => boolean;
};

export type RelaySocket = {
  /** つながるか、つながらずに切れたら解ける。切れたかは closed で見る */
  readonly ready: Promise<RelayEndpoint>;
  closed(): boolean;
  close(): void;
};

export function connectRelay({ relayUrl, ticket, connect, onItems, onLinked, onClosed, probeMs, probeWhen }: RelaySocketOptions): RelaySocket {
  let closed = false;
  const socket = connect(relayUrl, [EDITOR_PROTOCOL, `${EDITOR_TICKET_PROTOCOL_PREFIX}${ticket}`]);

  // 鍵を作り、中継へつながったら最初の通（公開鍵）を送る。つながる前の要求は、つながってから送る。
  // 出来事は鍵を作り終える前に届きうるので、受け取りは先に付け、鍵ができてから順に渡す
  const made = createRelayEndpoint("browser", { send: (text) => (socket.readyState === WebSocket.OPEN ? socket.send(text) : undefined) }, onItems, probeMs === undefined ? {} : { keepAliveMs: probeMs, ...(probeWhen === undefined ? {} : { keepAliveWhen: probeWhen }), onSilent: () => silent() });
  const opened = new Promise<void>((resolve) => {
    if (socket.readyState !== WebSocket.CONNECTING) resolve();
    else {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("close", () => resolve());
    }
  });
  socket.addEventListener("message", (event: MessageEvent) => {
    // 鍵の食い違いと改ざんは接続の誤りにする。中身はどこにも書かない
    if (typeof event.data === "string") void made.then((endpoint) => endpoint.receive(event.data as string)).catch(() => socket.close());
  });
  const ended = (endpoint: RelayEndpoint): void => {
    endpoint.close();
    if (closed) return;
    closed = true;
    onClosed();
  };
  // 回線が替わると、WebSocket は切れたと知らせないまま通を運ばなくなることがある
  const silent = (): void => {
    socket.close();
    void made.then(ended);
  };
  const ready = Promise.all([made, opened]).then(([endpoint]) => {
    if (socket.readyState === WebSocket.OPEN && !closed) {
      endpoint.start();
      onLinked();
    }
    socket.addEventListener("close", () => ended(endpoint));
    if (socket.readyState === WebSocket.CLOSED) ended(endpoint);
    return endpoint;
  });

  return {
    ready,
    closed: () => closed,
    close() {
      closed = true;
      socket.close();
    },
  };
}
