import { ND_FACTORY_APP_HEADER, ND_FACTORY_APP_VALUE } from "@nd-factory/contracts/app-mark";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// 本物のサーバーで立てる作り物のサイト。要求が届いたかを数えるので、Playwright の route（通信の規則より先に答える）は使わない

export const SECRET = "marked-page-secret";
export const COOKIE = "cookie-value-secret";
const WORKER = `self.addEventListener("install", () => skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(clients.claim()));
self.addEventListener("fetch", (event) => event.request.mode === "navigate" && event.respondWith(new Response("<title>${SECRET}</title>${SECRET}", { headers: { "content-type": "text/html" } })));`;

type Paths = Record<string, (response: ServerResponse) => void>;
const PATHS: Paths = {
  "/file": (response) => response.end(`<!doctype html><title>file</title><input type="file" style="position:fixed;inset:0">`),
  "/sw.js": (response) => response.setHeader("content-type", "text/javascript").end(WORKER),
  "/cookie": (response) => response.setHeader("set-cookie", `sid=${COOKIE}; HttpOnly`).end("cookie"),
  // 頭の `/` には印が無く、このパスにだけ印の付くサイト
  "/marked": (response) => response.setHeader(ND_FACTORY_APP_HEADER, ND_FACTORY_APP_VALUE).end(`<title>${SECRET}</title>${SECRET}`),
  "/denied": (response) => response.writeHead(403).end(`<title>${SECRET}</title>${SECRET}`),
};

/** `paths` に足すと、そのパスの答えを替えられる */
export type Site = { origin: string; hits: string[]; paths: Paths; close: () => void };

/** 1 つのホストのサイト。届いた要求（つないだだけのものと WebSocket を含む）を `hits` に集める。`marked` は nd-factory の印を付ける。本物の配信と同じく、`/assets/*` と 403 には付けない */
export async function serveSite(host: string, marked = false): Promise<Site> {
  const hits: string[] = [];
  const paths = { ...PATHS };
  const server = createServer((request: IncomingMessage, response) => {
    const url = new URL(request.url!, "http://site");
    if (url.pathname === "/favicon.ico") return void response.writeHead(404).end();
    hits.push(url.pathname);
    if (marked && !url.pathname.startsWith("/assets/") && url.pathname !== "/denied") response.setHeader(ND_FACTORY_APP_HEADER, ND_FACTORY_APP_VALUE);
    response.setHeader("content-type", "text/html");
    if (url.pathname === "/redirect") return void response.writeHead(302, { location: url.searchParams.get("to")! }).end();
    const answer = paths[url.pathname];
    if (answer) return answer(response);
    response.end(`<!doctype html><title>${host}</title>${marked ? `<meta name="${ND_FACTORY_APP_HEADER}" content="${ND_FACTORY_APP_VALUE}">${SECRET}` : `page of ${host}`}`);
  });
  server.on("upgrade", (_request, socket) => {
    hits.push("websocket");
    socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n");
  });
  // TLS でつながれると、形の違う要求として届く
  server.on("clientError", (_error, socket) => {
    hits.push("connection");
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://${host}:${(server.address() as AddressInfo).port}`, hits, paths, close: () => void server.close().closeAllConnections() };
}
