import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { EDITOR_PROTOCOL, EDITOR_TICKET_PROTOCOL_PREFIX } from "@nd-factory/core/editor-relay";
import { type RawData, type WebSocket, WebSocketServer } from "ws";

// 手元の Chrome への接続の、中継と、その先の nd ランタイムとコンテナの中の口。中継は通を渡すだけの偽物で、口と nd ランタイムのつなぎは本物を子プロセスで動かす。
// フロントの Worker の WebSocket は Playwright の差し替えに掛からないので、本物のサーバーで受ける。応答の形が wss だけを許すので、その場で作った証明書を使う

const source = (file: string): string => JSON.stringify(new URL(`../../../nd-runtime/src/${file}`, import.meta.url).href);
/** nd ランタイムの代わりに、接続の指示 1 件を渡す。docker exec の代わりに、口をこのプロセスで動かす。apps/* どうしは import しないので、パスで渡す */
const RUNTIME = `
import { Duplex, PassThrough } from "node:stream";
import { createBrowserLinks } from ${source("browser-links.ts")};
import { browserPortCommand, readBrowserState } from ${source("browser-port.ts")};
const [statePath, relay_url, session_id, connection_id, ticket] = process.argv.slice(1);
const links = createBrowserLinks({
  exec: async (args) => {
    const [input, output] = [new PassThrough(), new PassThrough()];
    void browserPortCommand(args.at(-1), input, output, statePath).then(() => { output.end(); console.log(JSON.stringify({ ended: true })); process.exit(0); });
    return { stream: Duplex.from({ readable: output, writable: input }), kill: () => void input.end() };
  },
  container: (id) => id,
  log: () => undefined,
  now: Date.now,
});
links.accept([{ session_id, connection_id, relay_url, ticket }]);
const timer = setInterval(async () => {
  const state = await readBrowserState(statePath);
  if (state === null) return;
  clearInterval(timer);
  console.log(JSON.stringify({ url: state.url }));
}, 20);
`;

export const TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";

/** コンテナの側の 1 回の接続。url は口が置いた控えの URL で、Playwright の connectOverCDP に渡せる */
export type ContainerSide = { url: Promise<string>; ended: Promise<void>; hasUrl(): boolean };
export type BrowserRelay = {
  /** フロントに渡す中継の URL */
  readonly url: string;
  /** フロントの接続が出したチケット */
  readonly tickets: string[];
  /** 中継を通った通 */
  readonly frames: string[];
  /** API が nd ランタイムへ接続の指示を渡したのと同じにする */
  instruct(sessionId: string, connectionId: string): ContainerSide;
  /** API か期限が、中継の両方の接続を切ったのと同じにする */
  cut(): void;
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
  const sides: { front?: WebSocket; runtime?: WebSocket } = {};
  const cut = () => {
    for (const side of Object.values(sides)) side.terminate();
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
  const children = new Set<ReturnType<typeof spawn>>();
  return {
    url: `wss://localhost:${portOf(secure)}/acme-test-ws`,
    tickets,
    frames,
    instruct(sessionId, connectionId) {
      const statePath = join(mkdtempSync(join(root, "container-")), "nd-browser.json");
      const child = spawn(process.execPath, ["--input-type=module", "-e", RUNTIME, "--", statePath, `ws://127.0.0.1:${portOf(plain)}/acme-test-ws`, sessionId, connectionId, TICKET], { stdio: ["ignore", "pipe", "inherit"] });
      children.add(child);
      let known = false;
      const ended = once(child, "close").then(() => undefined);
      const url = new Promise<string>((resolve) => {
        createInterface({ input: child.stdout }).on("line", (line) => {
          const said = JSON.parse(line) as { url?: string };
          if (said.url === undefined) return;
          known = true;
          resolve(said.url);
        });
      });
      return { url, ended, hasUrl: () => known };
    },
    cut,
    close() {
      cut();
      for (const child of children) child.kill();
      for (const server of [secure, plain]) server.close().closeAllConnections();
    },
  };
}
