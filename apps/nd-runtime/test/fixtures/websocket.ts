import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { Socket, type AddressInfo } from "node:net";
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
  /** つながっている接続のうち、黙らせていないものすべてに `wake` などの JSON のメッセージを送る */
  send(message: unknown): void;
  /**
   * `send` の後、クライアントがそのメッセージを処理し終えるまで、本物の時間で待つ（偽の時計を進める前に使う）。
   * 続けて ping を送り、送った接続のそれぞれから pong を待つ。クライアントはフレームを届いた順に処理するので、pong が返れば前のメッセージは処理済みである。
   * 黙らせた接続には送らず、pong も待たない（途中で捨てられた接続には何も届かない。クライアントが捨てた後の閉じる知らせが遅れても、待ちに数えない）。
   * `delayMs` は、送るのを遅らせる時間（到着の遅れを試すため）
   */
  sendAndWait(message: unknown, delayMs?: number): Promise<void>;
  /** つながっている接続を、サーバーから切る */
  dropAll(): void;
  /** つながっている接続を、終了の番号を付けた close のフレームで切る */
  closeAll(code: number): void;
  /** つながっている接続を、回線の誤り（RST）で切る */
  resetAll(): void;
  /** 今つながっている接続を、切らずに黙らせる（ping に pong を返さない。途中の NAT が接続を捨てた形）。後からつながった接続は黙らせない */
  silenceAll(): void;
  close(): Promise<void>;
};

export async function startSocketServer(): Promise<FakeSocketServer> {
  const sockets = new Set<Duplex>();
  const silenced = new Set<Duplex>();
  const connects: IncomingHttpHeaders[] = [];
  let reject: { status: number; headers: Record<string, string> } | undefined;
  const state = { pings: 0, closes: 0 };
  /** 接続ごとの、受けた pong の数 */
  const pongsBy = new Map<Duplex, number>();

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
    // 1 回の data に、続けて送られたフレームがまとめて届くことも、1 つのフレームが分かれて届くこともある。溜めて、そろったフレームから順に見る
    let pending = Buffer.alloc(0);
    socket.on("data", (data: Buffer) => {
      pending = Buffer.concat([pending, data]);
      for (let frame = takeFrame(pending); frame !== null; frame = takeFrame(pending)) {
        pending = pending.subarray(frame.size);
        if (frame.opcode === 0x9) {
          state.pings += 1;
          if (!silenced.has(socket)) socket.write(Buffer.from([0x8a, 0x00]));
        } else if (frame.opcode === 0xa) {
          pongsBy.set(socket, (pongsBy.get(socket) ?? 0) + 1);
        } else if (frame.opcode === 0x8) {
          state.closes += 1;
          socket.end(Buffer.from([0x88, 0x00]));
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  /** 黙らせていない接続（途中で捨てられていない接続） */
  const live = (): Duplex[] => [...sockets].filter((socket) => !silenced.has(socket));

  const send = (message: unknown): void => {
    const payload = Buffer.from(JSON.stringify(message));
    for (const socket of live()) socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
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
      const targets = live().map((socket) => ({ socket, expected: (pongsBy.get(socket) ?? 0) + 1 }));
      setTimeout(() => {
        send(message);
        for (const { socket } of targets) socket.write(Buffer.from([0x89, 0x00]));
      }, delayMs);
      await waitUntil(() => targets.every(({ socket, expected }) => (pongsBy.get(socket) ?? 0) >= expected));
    },
    dropAll: () => {
      for (const socket of sockets) socket.destroy();
    },
    closeAll: (code) => {
      for (const socket of sockets) socket.write(Buffer.from([0x88, 0x02, code >> 8, code & 0xff]));
    },
    resetAll: () => {
      for (const socket of sockets) if (socket instanceof Socket) socket.resetAndDestroy();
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

/** 先頭のフレームがそろっていれば、その opcode と、ヘッダ・マスク・本文を合わせた長さを返す。そろっていなければ null */
function takeFrame(buffer: Buffer): { opcode: number; size: number } | null {
  if (buffer.length < 2) return null;
  const masked = (buffer[1]! & 0x80) !== 0;
  const shortLength = buffer[1]! & 0x7f;
  const lengthBytes = shortLength === 126 ? 2 : shortLength === 127 ? 8 : 0;
  if (buffer.length < 2 + lengthBytes) return null;
  const payloadLength = shortLength === 126 ? buffer.readUInt16BE(2) : shortLength === 127 ? Number(buffer.readBigUInt64BE(2)) : shortLength;
  const size = 2 + lengthBytes + (masked ? 4 : 0) + payloadLength;
  if (buffer.length < size) return null;
  return { opcode: buffer[0]! & 0x0f, size };
}
