import { socketMessage, type SocketMessage } from "@nd-factory/contracts/machine-endpoint";
import { createClock } from "@nd-factory/core/clock";
import WebSocket, { type RawData } from "ws";
import { signedHeaders, type ClientContext } from "./client.ts";
import { readState } from "./state.ts";

// 起こす通知の WebSocket。`wake` か `input` を受けて `onMessage` を呼ぶだけで、会話の中身も token も載せない。
// 接続のときに Authorization と DPoP のヘッダを付け、拒まれた握手の状態コード（401・426・429）をつなぎ直しの判断に使う。
// 組み込みの `WebSocket` はどちらもできないので、握手・フレーム・ping は `ws` ライブラリに任せる

/** 9 分ごとに ping を送る（アイドル 10 分で切れないため） */
const PING_INTERVAL_MS = 540_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const MESSAGE_MAX_BYTES = 65_536;
const BACKOFF_FIRST_MS = 1_000;
const BACKOFF_MAX_MS = 300_000;
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

const systemClock = createClock();

/**
 * token と proof を載せてよい接続先か。`wss:` だけを許す。平文の `ws:` は、テストの偽のサーバーのためにループバックのときだけ許す
 * （`register` の接続先の検査と同じ考え方）
 */
export function isAllowedSocketUrl(url: URL): boolean {
  if (url.protocol === "wss:") return true;
  return url.protocol === "ws:" && LOOPBACK_HOSTS.includes(url.hostname);
}

/** つなぎ直すまでの待ち。1 秒から 5 分までの指数。`failures` は続けてつながらなかった回数（0 なら 1 秒） */
export function wakeBackoffMs(failures: number): number {
  return Math.min(BACKOFF_FIRST_MS * 2 ** Math.max(failures, 0), BACKOFF_MAX_MS);
}

export type WakeClosed = {
  /** つながった後に切れた（握手に成功していた） */
  everOpened: boolean;
  /** 握手が拒まれたときの HTTP の状態コード（401・409・426・429 など）。つながらなかった理由が回線なら無し */
  status?: number;
  /** 429 の `Retry-After`（秒） */
  retryAfterSeconds?: number;
};

export type WakeHooks = {
  /** 握手に成功した */
  onOpen?: () => void;
  /** 切れた・つながらなかった。こちらから `close` したときは呼ばない */
  onClosed?: (info: WakeClosed) => void;
  /** ping の間隔（テスト用。既定 9 分） */
  pingMs?: number;
};

export type WakeHandle = { close: () => void; connected: () => boolean };

/**
 * `socket_url` へ、token と proof（`htm` は `GET`）とヘッダ `ND-Runtime-Version` を付けて 1 本つなぐ。つなぐ要求もほかの要求と同じく
 * 送る時刻のファイルに書いてから送る。通知を受けたら種類を付けて `onMessage` を呼び、9 分ごとに ping を送る。
 * つなぎ直しの待ちは呼ぶ側が持つ（`wakeBackoffMs`）
 */
export function connectWake(ctx: ClientContext, onMessage: (type: SocketMessage["type"]) => void, hooks: WakeHooks = {}): WakeHandle {
  let ws: WebSocket | null = null;
  let open = false;
  let everOpened = false;
  let finished = false;
  let closedByUs = false;
  let pingTimer: NodeJS.Timeout | undefined;

  const finish = (info: Omit<WakeClosed, "everOpened">): void => {
    if (finished) return;
    finished = true;
    open = false;
    if (pingTimer !== undefined) clearInterval(pingTimer);
    if (!closedByUs) hooks.onClosed?.({ everOpened, ...info });
  };

  void (async () => {
    const state = await readState(ctx.dir);
    if (finished || state?.socket_url === undefined || state.token === undefined || state.key_jwk === undefined) return finish({});
    let url: URL;
    try {
      url = new URL(state.socket_url);
    } catch {
      return finish({});
    }
    // token と proof を平文で流さない
    if (!isAllowedSocketUrl(url)) return finish({});
    const now = ctx.nowMs ?? systemClock.epochMs;
    let headers: Record<string, string>;
    try {
      headers = await signedHeaders(ctx, state, { method: "GET", url: state.socket_url, body: new Uint8Array(), sentAt: now() });
    } catch {
      return finish({});
    }
    if (finished) return;
    const socket = new WebSocket(state.socket_url, { headers, handshakeTimeout: HANDSHAKE_TIMEOUT_MS, maxPayload: MESSAGE_MAX_BYTES, followRedirects: false, perMessageDeflate: false });
    ws = socket;
    // 握手が拒まれた（101 以外）。状態コードと Retry-After を知らせる
    socket.on("unexpected-response", (req, res) => {
      const retryAfter = Number(res.headers["retry-after"]);
      res.resume();
      finish({ ...(res.statusCode === undefined ? {} : { status: res.statusCode }), ...(Number.isFinite(retryAfter) ? { retryAfterSeconds: retryAfter } : {}) });
      req.destroy();
    });
    socket.on("open", () => {
      if (finished) return socket.terminate();
      open = true;
      everOpened = true;
      hooks.onOpen?.();
      pingTimer = setInterval(() => socket.ping(), hooks.pingMs ?? PING_INTERVAL_MS);
      pingTimer.unref();
    });
    socket.on("message", (data: RawData, isBinary: boolean) => {
      const type = isBinary ? null : messageType(rawToString(data));
      if (type !== null) onMessage(type);
    });
    socket.on("error", () => finish({}));
    socket.on("close", () => finish({}));
  })();

  return {
    connected: () => open,
    close: () => {
      closedByUs = true;
      if (ws !== null) {
        if (open) ws.close(1000);
        else ws.terminate();
      }
      finish({});
    },
  };
}

function rawToString(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data).toString("utf8");
}

function messageType(text: string): SocketMessage["type"] | null {
  try {
    return socketMessage.parse(JSON.parse(text)).type;
  } catch {
    return null;
  }
}
