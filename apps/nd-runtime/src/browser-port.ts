import { timingSafeEqual } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 外部ではなく、コンテナの中のループバックで CDP のクライアントを受ける
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { browserEvent, browserReply, browserRequest, type BrowserReply, relayedBrowserRequest, type RelayedBrowserRequest } from "@nd-factory/contracts/browser-extension";
import { idOf } from "@nd-factory/contracts/ids";
import { newTokenSecret } from "@nd-factory/core/ids";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { type BrowserAsk, type CdpClient, createCdpClient } from "./browser-cdp.ts";
import { readJsonFile } from "./questions.ts";
import { writeFileAtomic } from "./state.ts";

// コンテナの中の CDP の口（docs/nd-factory/detail/nd-browser.md の「コンテナの中の口」）。nd ランタイムが、つないだ接続ごとに docker exec -i で 1 本打ち、
// 拡張機能への頼みと答えを標準入出力の 1 行 1 つの JSON で運ぶ。口は 127.0.0.1 の空いたポートだけで待ち、URL の合言葉が合わなければ 404 を返す。
// 命令・URL・合言葉は、標準エラーにもファイルの記録にも書かない。合言葉を置くのは、所有者だけが読める接続の控え（BROWSER_STATE_FILE）だけである

/** 今の接続の控え。`nd-browser` が読む */
export const BROWSER_STATE_FILE = "/work/.nd/run/nd-browser.json";
const browserState = z.strictObject({ connection_id: idOf("bcn"), url: z.string().regex(/^ws:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}$/) });
export type BrowserState = z.infer<typeof browserState>;
export const readBrowserState = async (path: string): Promise<BrowserState | null> => await readJsonFile(path, browserState);

/** 口から nd ランタイムへの 1 行 */
export const portRequestLine = z.strictObject({ id: z.int().min(1).max(0xffff_ffff), request: relayedBrowserRequest });
/** nd ランタイムから口への 1 行。頼みへの答えか、頼みによらない知らせ */
const portInputLine = z.union([z.strictObject({ id: z.int(), reply: browserReply }), z.strictObject({ event: browserEvent })]);
export type PortInputLine = z.infer<typeof portInputLine>;

/** 使い終わったことを知らせてから、フロントが切るのを待つ長さ（ミリ秒）。過ぎたら口の側から切る */
const FINISH_WAIT_MS = 3_000;

/** 答えの届かないまま切れた命令への誤り。送信や申込を、AI が確かめずにやり直さないようにする */
const CLOSED = "PC の Chrome との接続が切れました。この命令が実行されたかは分かりません。やり直す前に、ページの状態を確かめてください";
/** 上の誤りをクライアントが受け取るのを待つ長さ（ミリ秒） */
const LEAVE_WAIT_MS = 1_000;

/** 待っている命令の誤りを送り終えてから閉じる。閉じ返さないクライアントは待たない */
async function dismiss(socket: WebSocket): Promise<void> {
  // 誤りを作るのは、断った後のマイクロタスク
  await new Promise((resolve) => setImmediate(resolve));
  const left = new Promise((resolve) => socket.once("close", resolve));
  socket.close();
  const timer = setTimeout(() => socket.terminate(), LEAVE_WAIT_MS);
  await left;
  clearTimeout(timer);
}

/** 1 行の JSON を形で読む。読めなければ null */
export function lineOf<T>(line: string, shape: z.ZodType<T>): T | null {
  try {
    return shape.safeParse(JSON.parse(line)).data ?? null;
  } catch {
    return null;
  }
}

/** URL の合言葉が合うか。比べる時間から当てられないようにする */
function hasSecret(request: IncomingMessage, secret: string): boolean {
  const [given, wanted] = [Buffer.from(request.url ?? ""), Buffer.from(`/${secret}`)];
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** `browser-port <接続の ID>`。標準入力が閉じるか、`nd-browser close` で終わる */
export async function browserPortCommand(connectionId: string, input: Readable, output: Writable, statePath: string = BROWSER_STATE_FILE): Promise<number> {
  const secret = newTokenSecret();
  const waiting = new Map<number, { resolve(reply: BrowserReply): void; reject(error: Error): void }>();
  let nextId = 1;
  /** 今つないでいる CDP のクライアント。同時に 1 つだけ受ける */
  const active: { now: { readonly socket: WebSocket; readonly client: CdpClient } | null } = { now: null };
  let finish = (): void => undefined;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const send = (request: RelayedBrowserRequest): Promise<BrowserReply> => {
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      output.write(`${JSON.stringify({ id, request })}\n`);
    });
  };
  const ask: BrowserAsk = (request) => {
    // 一覧に無い命令は、中継へ出さずにここで断る。拡張機能も同じ一覧で断る
    const checked = browserRequest.safeParse(request);
    return checked.success ? send(checked.data) : Promise.resolve({ ok: false, error: "invalid" });
  };

  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("line", (line) => {
    const value = lineOf(line, portInputLine);
    if (value === null) return;
    if ("event" in value) return active.now?.client.event(value.event);
    waiting.get(value.id)?.resolve(value.reply);
    waiting.delete(value.id);
  });
  lines.on("error", finish);
  lines.on("close", finish);

  let leaving = false;
  /** `nd-browser close`。先に知らせてフロントに切らせると、途中で切れたのではないと分かる。前の版のフロントは、知らない頼みとして答えるので、そこで終わる */
  const leave = (): void => {
    leaving = true;
    void send({ op: "finish" }).then(finish, finish);
    setTimeout(finish, FINISH_WAIT_MS).unref();
  };

  const server = createServer((request, response) => {
    // 控えの接続が生きているかを見る GET と、切る DELETE だけを受ける
    const known = !leaving && hasSecret(request, secret) && (request.method === "GET" || request.method === "DELETE");
    response.writeHead(known ? 204 : 404).end(request.method === "DELETE" && known ? leave : undefined);
  });
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on("upgrade", (request, socket, head) => {
    const refusal = !hasSecret(request, secret) ? "404 Not Found" : active.now !== null ? "409 Conflict" : null;
    if (refusal !== null) return void socket.end(`HTTP/1.1 ${refusal}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    sockets.handleUpgrade(request, socket, head, (opened) => {
      const client = createCdpClient(ask, (message) => opened.send(JSON.stringify(message), () => undefined));
      active.now = { socket: opened, client };
      opened.on("message", (data: Buffer) => client.receive(data.toString("utf8")));
      opened.on("error", () => undefined);
      opened.on("close", () => {
        client.close();
        active.now = null;
      });
    });
  });

  let url: string | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    // 拡張機能まで届いて初めて「つながった」とする。答えの中身は使わない
    const reached = await Promise.race([ask({ op: "tabs" }).then(() => true), finished.then(() => false)]);
    if (reached) {
      const opened = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/${secret}`;
      await mkdir(dirname(statePath), { recursive: true });
      await writeFileAtomic(statePath, JSON.stringify({ connection_id: connectionId, url: opened }), 0o600);
      url = opened;
      await finished;
    }
    return 0;
  } finally {
    for (const one of waiting.values()) one.reject(new Error(CLOSED));
    server.closeAllConnections();
    server.close();
    lines.close();
    // 標準入力が開いたままだと、プログラムが終わらない
    input.destroy();
    // 後からつないだ接続の控えは消さない
    if (url !== null && (await readBrowserState(statePath))?.url === url) await rm(statePath, { force: true });
    if (active.now !== null) await dismiss(active.now.socket);
  }
}
