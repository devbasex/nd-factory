import { createRelayEndpoint, EDITOR_TICKET_HEADER, RELAY_LIMITS, RelayProtocolError, type RelayEndpointOptions, type RelayItem } from "@nd-factory/core/editor-relay";
import WebSocket from "ws";

// 中継（docs/nd-factory/detail/session-editor.md の「中継の運び方」）へ、nd ランタイムの側から 1 本つなぐ。セッションのエディターと、手元の Chrome が使う。
// 起こす合図の WebSocket とは別につなぎ、登録の token を使わないので、要求を 1 本ずつ送る列に入れない。中身は運び方が暗号化するので、中継には暗号文しか見えない。
// チケット・通の中身・接続の ID はログに出さない。ログは出来事と理由のコードだけにする

export type RelayLinkDeps = {
  /** 中継へつなぐ。既定は ws で、チケットはヘッダーに載せ、Origin を送らない */
  readonly connect?: (url: string, ticket: string) => WebSocket;
  readonly log: (kind: string, fields?: Record<string, unknown>) => void;
  readonly relayOptions?: RelayEndpointOptions;
};

export type RelayLink = {
  /** 項目を送る。切れた後は捨てる */
  send(item: RelayItem): void;
  /** 相手の受け取りが上限まで返っておらず、送る項目が溜まる一方か */
  busy(): boolean;
  close(): void;
};

type RelayLinkUse = {
  /** ログの出来事の名前の頭 */
  readonly name: "editor" | "browser";
  readonly onItems: (items: RelayItem[]) => void;
  /** 切れたか、close を呼んだ。1 回だけ呼ぶ */
  readonly onClosed: () => void;
};

const defaultConnect = (url: string, ticket: string): WebSocket => new WebSocket(url, { headers: { [EDITOR_TICKET_HEADER]: ticket }, perMessageDeflate: false });

/** 鍵を作り、中継へつなぎ始める。つながるのは待たない */
export async function openRelayLink(target: { readonly relay_url: string; readonly ticket: string }, { connect = defaultConnect, log, relayOptions }: RelayLinkDeps, { name, onItems, onClosed }: RelayLinkUse): Promise<RelayLink> {
  let socket: WebSocket | null = null;
  let closed = false;
  const endpoint = await createRelayEndpoint("runtime", { send: (text) => (socket?.readyState === WebSocket.OPEN ? socket.send(text) : undefined) }, onItems, relayOptions);
  const close = (): void => {
    if (closed) return;
    closed = true;
    endpoint.close();
    socket?.terminate();
    onClosed();
  };
  socket = connect(target.relay_url, target.ticket);
  socket.on("open", () => {
    log(`${name}_linked`);
    endpoint.start();
  });
  socket.on("message", (data: Buffer) => {
    endpoint.receive(data.toString("utf8")).catch((error: unknown) => {
      // 鍵の食い違いと改ざんは、接続の誤り。中身は書かない
      log(`${name}_relay_error`, { reason: error instanceof RelayProtocolError ? "protocol" : "error" });
      close();
    });
  });
  socket.on("unexpected-response", (_req, res) => {
    log(`${name}_refused`, { status: res.statusCode });
    close();
  });
  socket.on("error", () => undefined);
  // 自分の接続が切れたら（中継が相手の切断・期限・閉じる操作で切った）、使う側が docker exec を止める
  socket.on("close", () => {
    log(`${name}_unlinked`);
    close();
  });
  return {
    send: (item) => {
      if (!closed) endpoint.send(item);
    },
    busy: () => endpoint.inFlight() >= RELAY_LIMITS.windowFrames,
    close,
  };
}
