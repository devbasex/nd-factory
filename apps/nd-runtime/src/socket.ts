import { createHash } from "node:crypto";
// 起こす通知の接続は、握手のヘッダ（token・proof）を付け、拒まれたときの状態コード（401・426・429）を見る必要がある。
// 組み込みの `WebSocket` はどちらもできないので、HTTP の `upgrade` で自分で握手する（nd ランタイムの署名つきの要求が自分で再送の方針を持つのと同じ理由）
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- nd ランタイムの WebSocket の握手は自分で持つ
import { request as httpRequest, type IncomingMessage } from "node:http";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 同上
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { socketMessage } from "@nd-factory/contracts/machine-endpoint";
import { createClock } from "@nd-factory/core/clock";
import { newTokenSecret } from "@nd-factory/core/ids";
import { signedHeaders, type ClientContext } from "./client.ts";
import { readState } from "./state.ts";

// 起こす通知の WebSocket。`wake` を受けて `onWake` を呼ぶだけで、会話の中身も token も載せない。
// 接続のときに Authorization と DPoP のヘッダを付けるため、組み込みの `WebSocket` ではなく、HTTP の `upgrade` で最小のクライアントを持つ
// （失敗した握手の状態コード（401・426・429）を、つなぎ直しの判断に使うためでもある）

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** 9 分ごとに ping を送る（アイドル 10 分で切れないため） */
const PING_INTERVAL_MS = 540_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const MESSAGE_MAX_BYTES = 65_536;
const BACKOFF_FIRST_MS = 1_000;
const BACKOFF_MAX_MS = 300_000;

const systemClock = createClock();

/** 乱数のバイト列（乱数は横断の部品から取る。プラットフォームの決定 91） */
function randomBytesOf(length: number): Buffer {
  return Buffer.from(newTokenSecret(), "base64url").subarray(0, length);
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
 * 送る時刻のファイルに書いてから送る。`wake` を受けたら `onWake` を呼び、9 分ごとに ping を送る。
 * つなぎ直しの待ちは呼ぶ側が持つ（`wakeBackoffMs`）
 */
export function connectWake(ctx: ClientContext, onWake: () => void, hooks: WakeHooks = {}): WakeHandle {
  let socket: Duplex | null = null;
  let open = false;
  let everOpened = false;
  let finished = false;
  let closedByUs = false;
  let pingTimer: NodeJS.Timeout | undefined;
  let abort: (() => void) | undefined;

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
    const tls = url.protocol === "wss:";
    if (!tls && url.protocol !== "ws:") return finish({});
    const now = ctx.nowMs ?? systemClock.epochMs;
    const key = randomBytesOf(16).toString("base64");
    let headers: Record<string, string>;
    try {
      headers = await signedHeaders(ctx, state, { method: "GET", url: state.socket_url, body: new Uint8Array(), sentAt: now() });
    } catch {
      return finish({});
    }
    if (finished) return;
    const send = tls ? httpsRequest : httpRequest;
    const req = send(
      {
        protocol: tls ? "https:" : "http:",
        hostname: url.hostname,
        port: url.port === "" ? undefined : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { ...headers, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": key },
        timeout: HANDSHAKE_TIMEOUT_MS,
      },
    );
    abort = () => req.destroy();
    req.on("timeout", () => req.destroy());
    req.on("error", () => finish({}));
    // 握手が拒まれた（101 以外）
    req.on("response", (res: IncomingMessage) => {
      const retryAfter = Number(res.headers["retry-after"]);
      res.resume();
      finish({ ...(res.statusCode === undefined ? {} : { status: res.statusCode }), ...(Number.isFinite(retryAfter) ? { retryAfterSeconds: retryAfter } : {}) });
    });
    req.on("upgrade", (res: IncomingMessage, sock: Duplex, head: Buffer) => {
      const expected = createHash("sha1").update(key + WS_GUID).digest("base64");
      if (res.headers["sec-websocket-accept"] !== expected || finished) {
        sock.destroy();
        return finish({});
      }
      socket = sock;
      open = true;
      everOpened = true;
      abort = () => sock.destroy();
      req.setTimeout(0);
      hooks.onOpen?.();
      pingTimer = setInterval(() => writeFrame(sock, 0x9, Buffer.alloc(0)), hooks.pingMs ?? PING_INTERVAL_MS);
      pingTimer.unref();
      const reader = frameReader(
        (opcode, payload) => {
          if (opcode === 0x1) {
            if (isWake(payload)) onWake();
          } else if (opcode === 0x9) {
            writeFrame(sock, 0xa, payload);
          } else if (opcode === 0x8) {
            writeFrame(sock, 0x8, payload.subarray(0, 2));
            sock.end();
          }
        },
        () => sock.destroy(),
      );
      sock.on("data", (data: Buffer) => reader(data));
      sock.on("error", () => undefined);
      sock.on("close", () => finish({}));
      if (head.length > 0) reader(head);
    });
    req.end();
  })();

  return {
    connected: () => open,
    close: () => {
      closedByUs = true;
      if (socket !== null && open) {
        writeFrame(socket, 0x8, Buffer.from([0x03, 0xe8]));
        socket.end();
      }
      abort?.();
      finish({});
    },
  };
}

function isWake(payload: Buffer): boolean {
  try {
    return socketMessage.safeParse(JSON.parse(payload.toString("utf8"))).success;
  } catch {
    return false;
  }
}

/** クライアントのフレームはマスクして送る（RFC 6455） */
function writeFrame(socket: Duplex, opcode: number, payload: Buffer): void {
  if (socket.destroyed || !socket.writable) return;
  const mask = randomBytesOf(4);
  const header: number[] = [0x80 | opcode];
  if (payload.length < 126) header.push(0x80 | payload.length);
  else {
    header.push(0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff);
  }
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i += 1) masked[i] = (masked[i] ?? 0) ^ (mask[i % 4] ?? 0);
  socket.write(Buffer.concat([Buffer.from(header), mask, masked]));
}

/** サーバーからのフレームを読み、完成したメッセージごとに呼ぶ。分割されたメッセージはつなぐ。大きすぎるものは捨てて閉じる */
function frameReader(onMessage: (opcode: number, payload: Buffer) => void, onTooLarge: () => void): (data: Buffer) => void {
  let buffer: Buffer = Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentOpcode = 0;
  return (data) => {
    buffer = Buffer.concat([buffer, data]);
    for (;;) {
      if (buffer.length < 2) return;
      const first = buffer[0] ?? 0;
      const second = buffer[1] ?? 0;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(MESSAGE_MAX_BYTES)) return onTooLarge();
        length = Number(big);
        offset = 10;
      }
      if (length > MESSAGE_MAX_BYTES) return onTooLarge();
      const maskLength = masked ? 4 : 0;
      if (buffer.length < offset + maskLength + length) return;
      const payload = Buffer.from(buffer.subarray(offset + maskLength, offset + maskLength + length));
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i += 1) payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
      }
      buffer = Buffer.from(buffer.subarray(offset + maskLength + length));
      if (opcode >= 0x8) {
        onMessage(opcode, payload);
      } else if (opcode === 0x0) {
        fragments.push(payload);
        if (fin) {
          onMessage(fragmentOpcode, Buffer.concat(fragments));
          fragments = [];
        }
      } else if (fin) {
        onMessage(opcode, payload);
      } else {
        fragmentOpcode = opcode;
        fragments = [payload];
      }
    }
  };
}
