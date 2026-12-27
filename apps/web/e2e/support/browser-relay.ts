import { type ChildProcessByStdio, execFileSync, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { EDITOR_PROTOCOL, EDITOR_TICKET_PROTOCOL_PREFIX } from "@nd-factory/core/editor-relay";
import { type RawData, type WebSocket, WebSocketServer } from "ws";

// 手元の Chrome への接続の、中継と、その先の nd ランタイムとコンテナの中の口。中継は通を渡すだけの偽物で、口と nd ランタイムのつなぎは本物を子プロセスで動かす。
// フロントの Worker の WebSocket は Playwright の差し替えに掛からないので、本物のサーバーで受ける。応答の形が wss だけを許すので、その場で作った証明書を使う

const source = (file: string): string => JSON.stringify(new URL(`../../../nd-runtime/src/${file}`, import.meta.url).href);
/** nd ランタイムの代わりに、標準入力の 1 行ごとに接続の指示 1 件を渡し、持つ接続が無くなったら終わる。セッションのつなぎは本体の中の実装で開き、docker exec の代わりに、口をこのプロセスで動かす。apps/* どうしは import しないので、パスで渡す */
const RUNTIME = `
import { createInterface } from "node:readline";
import { Duplex, PassThrough } from "node:stream";
import { createBrowserLinks } from ${source("browser-links.ts")};
import { browserPortCommand, readBrowserState } from ${source("browser-port.ts")};
import { OPERATIONS } from ${source("docker-operations/editor.ts")};
import { createExecStreams } from ${source("docker-operations/streams.ts")};
import { createJobs } from ${source("session-jobs/editor.ts")};
import { createSessionLinks } from ${source("session-links.ts")};
const [statePath] = process.argv.slice(1);
const exec = async (args) => {
  const [input, output] = [new PassThrough(), new PassThrough()];
  void browserPortCommand(args.at(-1), input, output, statePath).then(() => void output.end());
  return { stream: Duplex.from({ readable: output, writable: input }), kill: () => void input.end() };
};
const machineId = "example-machine";
const operations = {
  machineId,
  // セッションのコンテナが、このマシンのものかの確かめに答える
  docker: async () => ({ code: 0, stdout: "example-container " + machineId + " session", stderr: "" }),
  streams: createExecStreams(exec, new AbortController().signal),
};
const jobs = createJobs({ operate: async (operation) => await OPERATIONS[operation.name](operations, operation) });
const links = createBrowserLinks({
  links: createSessionLinks({ works: () => false }, jobs),
  log: () => undefined,
  now: Date.now,
});
createInterface({ input: process.stdin }).on("line", (line) => links.accept([JSON.parse(line)]));
let [known, started] = [null, false];
setInterval(async () => {
  const state = await readBrowserState(statePath);
  if (state !== null && state.url !== known) console.log(JSON.stringify({ url: (known = state.url) }));
  started ||= links.size() > 0;
  if (started && state === null && links.size() === 0) process.exit(0);
}, 20);
`;

export const TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";

/** コンテナの側の 1 回の接続。途切れてつなぎ直しても同じものが続く。ended は、nd ランタイムが接続を終えると解ける。url は口が置いた控えの URL で、Playwright の connectOverCDP に渡せる。別のページがつなぎ直して口が替わると、新しい URL になる */
export type ContainerSide = { url: Promise<string>; ended: Promise<void>; hasUrl(): boolean };
export type BrowserRelay = {
  /** フロントに渡す中継の URL */
  readonly url: string;
  /** フロントの接続が出したチケット */
  readonly tickets: string[];
  /** 中継を通った通 */
  readonly frames: string[];
  /** API が nd ランタイムへ接続の指示を渡したのと同じにする。同じ接続の nd ランタイムが動いていれば、そこへ渡す */
  instruct(sessionId: string, connectionId: string): ContainerSide;
  /** フロントの側の中継が切れるたびに呼ぶ */
  onLost(listener: () => void): void;
  /** API か期限が、中継の両方の接続を切ったのと同じにする */
  cut(side?: "front" | "runtime"): void;
  /** nd ランタイムが更新で起き直したのと同じにする。次の指示は、新しい nd ランタイムが受ける */
  restartRuntime(): Promise<void>;
  close(): void;
};

export async function serveBrowserRelay(): Promise<BrowserRelay> {
  const root = mkdtempSync(join(tmpdir(), "nd-relay-"));
  const [key, cert] = [join(root, "key.pem"), join(root, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const secure = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) });
  const plain = createHttpServer();
  const tickets: string[] = [];
  const frames: string[] = [];
  const losses = new EventEmitter();
  const sides: { front?: WebSocket; runtime?: WebSocket } = {};
  const cut = (side?: "front" | "runtime") => {
    for (const socket of side === undefined ? Object.values(sides) : [sides[side]]) socket?.terminate();
  };
  const linkSide = (own: "front" | "runtime", peer: "front" | "runtime") => (socket: WebSocket) => {
    sides[own] = socket;
    socket.on("message", (data: RawData) => {
      const text = (data as Buffer).toString("utf8");
      frames.push(text);
      sides[peer]?.send(text);
    });
    // 片方が切れたら、もう片方も切る
    socket.on("close", () => {
      if (sides[own] !== socket) return;
      delete sides[own];
      if (own === "front") losses.emit("lost");
      sides[peer]?.terminate();
    });
  };
  const front = new WebSocketServer({ server: secure, handleProtocols: (protocols) => (protocols.has(EDITOR_PROTOCOL) ? EDITOR_PROTOCOL : false) });
  front.on("connection", (socket, request) => {
    const ticket = String(request.headers["sec-websocket-protocol"]).split(",").map((one) => one.trim()).find((one) => one.startsWith(EDITOR_TICKET_PROTOCOL_PREFIX));
    tickets.push((ticket ?? "").slice(EDITOR_TICKET_PROTOCOL_PREFIX.length));
    linkSide("front", "runtime")(socket);
  });
  new WebSocketServer({ server: plain }).on("connection", linkSide("runtime", "front"));
  for (const server of [secure, plain]) await once(server.listen(0, "127.0.0.1"), "listening");
  const portOf = (server: typeof secure | typeof plain) => (server.address() as AddressInfo).port;
  const running = new Map<string, { child: ChildProcessByStdio<Writable, Readable, null>; side: ContainerSide }>();
  return {
    url: `wss://localhost:${portOf(secure)}/acme-test-ws`,
    tickets,
    frames,
    instruct(sessionId, connectionId) {
      const instruction = `${JSON.stringify({ session_id: sessionId, connection_id: connectionId, relay_url: `ws://127.0.0.1:${portOf(plain)}/acme-test-ws`, ticket: TICKET })}\n`;
      const before = running.get(connectionId);
      if (before !== undefined) {
        before.child.stdin.write(instruction);
        return before.side;
      }
      const statePath = join(mkdtempSync(join(root, "container-")), "nd-browser.json");
      const child = spawn(process.execPath, ["--input-type=module", "-e", RUNTIME, "--", statePath], { stdio: ["pipe", "pipe", "inherit"] });
      child.stdin.write(instruction);
      let known = false;
      const ended = once(child, "close").then(() => void running.delete(connectionId));
      const url = new Promise<string>((resolve) => {
        createInterface({ input: child.stdout }).on("line", (line) => {
          known = true;
          const { url } = JSON.parse(line) as { url: string };
          resolve(url);
          side.url = Promise.resolve(url);
        });
      });
      const side: ContainerSide = { url, ended, hasUrl: () => known };
      running.set(connectionId, { child, side });
      return side;
    },
    onLost: (listener) => void losses.on("lost", listener),
    cut,
    async restartRuntime() {
      const stopping = [...running.values()];
      for (const { child } of stopping) child.kill();
      await Promise.all(stopping.map(({ side }) => side.ended));
    },
    close() {
      cut();
      for (const { child } of running.values()) child.kill();
      for (const server of [secure, plain]) server.close().closeAllConnections();
    },
  };
}
