import { decodeHttp, encodeHttp, type EditorFileTarget, RELAY_KINDS, type RelayHttpRequestHead, type RelayItem } from "@nd-factory/core/editor-relay";

// 中継の 1 本に、VS Code の WebSocket と HTTP の要求を束ねる（docs/nd-factory/detail/session-editor.md の「中継の運び方」）。
// 接続と要求の 1 つごとに番号（channel）を振り、nd ランタイムはその番号ごとに docker exec を 1 本打って code-server へ開く。
// 中継が切れたら、開いている接続を閉じ（VS Code が自分でつなぎ直す）、待っている要求は 502 で返す

/** 中継から届いた、VS Code の WebSocket 1 本への通 */
export type SocketSink = { message(data: Uint8Array, binary: boolean): void; closed(): void };
export type LinkSocket = { send(data: Uint8Array, binary: boolean): void; close(): void };
export type HttpReply = { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: Uint8Array };

export type EditorLink = {
  /** code-server の path（`/` で始まり query を含む）へ WebSocket を開く */
  openSocket(path: string, sink: SocketSink): LinkSocket;
  /** code-server へ HTTP の要求を送る */
  request(head: RelayHttpRequestHead, body: Uint8Array): Promise<HttpReply>;
  /** 開いている VS Code に、ファイルのその行を出させる。nd ランタイムの応答を、HTTP の応答と同じ形で返す */
  openFile(target: EditorFileTarget): Promise<HttpReply>;
  /** 中継から届いた項目を、番号ごとの接続と要求へ渡す */
  receive(items: readonly RelayItem[]): void;
  /** 中継が切れた。開いている接続を閉じ、待っている要求を 502 で返す。以後の接続と要求もすぐ閉じる */
  drop(): void;
};

/** 中継が切れたときと、nd ランタイムの応答が読めないときに返す応答 */
const BAD_GATEWAY: HttpReply = { status: 502, headers: {}, body: new Uint8Array() };

function stringHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof raw !== "object" || raw === null) return out;
  for (const [name, value] of Object.entries(raw)) if (typeof value === "string") out[name] = value;
  return out;
}

function replyOf(data: Uint8Array): HttpReply {
  try {
    const { head, body } = decodeHttp(data);
    const status = head["status"];
    return typeof status === "number" && Number.isInteger(status) ? { status, headers: stringHeaders(head["headers"]), body } : BAD_GATEWAY;
  } catch {
    return BAD_GATEWAY;
  }
}

export function createEditorLink(send: (item: RelayItem) => void): EditorLink {
  const sockets = new Map<number, SocketSink>();
  const pending = new Map<number, (reply: HttpReply) => void>();
  let nextChannel = 1;
  let dropped = false;
  const channel = (): number => {
    const id = nextChannel;
    nextChannel = nextChannel >= 0xffff_ffff ? 1 : nextChannel + 1;
    return id;
  };

  // 応答を 1 つ待つ項目（HTTP の要求とファイルの行を開く）を送る
  const ask = (kind: number, data: Uint8Array): Promise<HttpReply> => {
    if (dropped) return Promise.resolve(BAD_GATEWAY);
    const id = channel();
    return new Promise((resolve) => {
      pending.set(id, resolve);
      send({ channel: id, kind, data });
    });
  };

  return {
    openSocket(path, sink) {
      const id = channel();
      if (dropped) {
        queueMicrotask(() => sink.closed());
        return { send: () => undefined, close: () => undefined };
      }
      sockets.set(id, sink);
      send({ channel: id, kind: RELAY_KINDS.open, data: new TextEncoder().encode(path) });
      return {
        send(data, binary) {
          if (sockets.has(id)) send({ channel: id, kind: binary ? RELAY_KINDS.binary : RELAY_KINDS.text, data });
        },
        close() {
          if (sockets.delete(id)) send({ channel: id, kind: RELAY_KINDS.close, data: new Uint8Array() });
        },
      };
    },
    request(head, body) {
      return ask(RELAY_KINDS.httpRequest, encodeHttp(head, body));
    },
    openFile(target) {
      return ask(RELAY_KINDS.openFile, new TextEncoder().encode(JSON.stringify(target)));
    },
    receive(items) {
      for (const item of items) {
        if (item.kind === RELAY_KINDS.httpResponse) {
          const resolve = pending.get(item.channel);
          pending.delete(item.channel);
          resolve?.(replyOf(item.data));
        } else if (item.kind === RELAY_KINDS.text || item.kind === RELAY_KINDS.binary) {
          sockets.get(item.channel)?.message(item.data, item.kind === RELAY_KINDS.binary);
        } else if (item.kind === RELAY_KINDS.close) {
          const sink = sockets.get(item.channel);
          sockets.delete(item.channel);
          sink?.closed();
        }
      }
    },
    drop() {
      dropped = true;
      const sinks = [...sockets.values()];
      const waiting = [...pending.values()];
      sockets.clear();
      pending.clear();
      for (const sink of sinks) sink.closed();
      for (const resolve of waiting) resolve(BAD_GATEWAY);
    },
  };
}
