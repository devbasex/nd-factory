import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { waitUntil } from "./wait.ts";

// 偽の WebSocket API。握手（101 か、指定した状態コードの拒み）と、`wake` の送信と、クライアントの ping の数え方と、pong を返さない黙り方だけを持つ

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export type FakeSocketServer = {
  /** `ws://127.0.0.1:<port>/dev` */
  url: string;
  /** つないできた要求のヘッダ（握手の拒みも含む） */
  connects: IncomingHttpHeaders[];
  /** クライアントが送った ping の数 */
  pings: number;
  /** クライアントが close のフレームを送った数 */
  closes: number;
  /** 今つながっている接続の数 */
  open(): number;
  /** 次の握手を、この状態コードで拒む（`undefined` で拒むのをやめる） */
  rejectWith(status: number | undefined, headers?: Record<string, string>): void;
  /** つながっている接続すべてに `wake` などの JSON のメッセージを送る */
  send(message: unknown): void;
  /**
   * `send` の後、クライアントがそのメッセージを処理し終えるまで、本物の時間で待つ（偽の時計を進める前に使う）。
   * 続けて ping を送り、pong を待つ。クライアントはフレームを届いた順に処理するので、pong が返れば前のメッセージは処理済みである。
   * `delayMs` は、送るのを遅らせる時間（到着の遅れを試すため）
   */
  sendAndWait(message: unknown, delayMs?: number): Promise<void>;
  /** つながっている接続を、サーバー から切る */
  dropAll(): void;
  /** 今つながっている接続を、切らずに黙らせる（ping に pong を返さない。途中の NAT が接続を捨てた形）。後からつながった接続は黙らせない */
  silenceAll(): void;
  close(): Promise<void>;
};

export async function startSocketServer(): Promise<FakeSocketServer> {
  const sockets = new Set<Duplex>();
  const silenced = new Set<Duplex>();
  const connects: IncomingHttpHeaders[] = [];
  let reject: { status: number; headers: Record<string, string> } | undefined;
  const state = { pings: 0, pongs: 0, closes: 0 };

  const server = createServer();
  server.on("upgrade", (req, socket: Duplex) => {
    connects.push(req.headers);
    if (reject !== undefined) {
      const extra = Object.entries(reject.headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
      socket.write(`HTTP/1.1 ${reject.status} X\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}${WS_GUID}`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    // HTTP のサーバーのソケットは半分だけ閉じた形を許すので、クライアントが切ったら、こちらも閉じる
    socket.on("end", () => socket.destroy());
    socket.on("error", () => undefined);
    socket.on("data", (data: Buffer) => {
      // クライアントのフレームはマスクされている。先頭のフレームの opcode だけを見る
      const opcode = (data[0] ?? 0) & 0x0f;
      if (opcode === 0x9) {
        state.pings += 1;
        if (!silenced.has(socket)) socket.write(Buffer.from([0x8a, 0x00]));
      } else if (opcode === 0xa) {
        state.pongs += 1;
      } else if (opcode === 0x8) {
        state.closes += 1;
        socket.end(Buffer.from([0x88, 0x00]));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const send = (message: unknown): void => {
    const payload = Buffer.from(JSON.stringify(message));
    for (const socket of sockets) socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
  };

  return {
    url: `ws://127.0.0.1:${port}/dev`,
    connects,
    get pings() {
      return state.pings;
    },
    get closes() {
      return state.closes;
    },
    open: () => sockets.size,
    rejectWith: (status, headers = {}) => {
      reject = status === undefined ? undefined : { status, headers };
    },
    send,
    sendAndWait: async (message, delayMs = 0) => {
      const expected = state.pongs + sockets.size;
      setTimeout(() => {
        send(message);
        for (const socket of sockets) socket.write(Buffer.from([0x89, 0x00]));
      }, delayMs);
      await waitUntil(() => state.pongs >= expected);
    },
    dropAll: () => {
      for (const socket of sockets) socket.destroy();
    },
    silenceAll: () => {
      for (const socket of sockets) silenced.add(socket);
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
