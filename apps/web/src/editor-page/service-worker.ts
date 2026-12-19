import { editorPageConfigSchema } from "@nd-factory/contracts/web-config";
import { newTokenSecret } from "@nd-factory/core/ids";
import type { HttpReply } from "./link.ts";
import { requestChannel, workbenchTarget, type RelayedRequest, type RelayedResponse } from "./protocol.ts";
import { browserResponse, relayHead, STATIC_CACHE_PREFIX, staticCacheName } from "./sw-rules.ts";

// エディターのオリジンの Service Worker（/sw.js）。VS Code の画面（/w/<リンク>/ の下）の HTTP を受け、リンクごとの BroadcastChannel で
// 読み込むページへ渡し、中継に載せる。中継を通らずに外へ出る要求を作らない。読み込むページ・スクリプト・設定の値は受けない（CloudFront から読む）。
// code-server の版ごとの静的なファイルは版ごとの器に保存し、ほかの版の器は消す。状態は持たない（止められても、次の要求で同じに動く）

type FetchEvent = { request: Request; respondWith(response: Promise<Response>): void };
type Waitable = { waitUntil(done: Promise<unknown>): void };
type Scope = {
  location: { origin: string };
  fetch: typeof fetch;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
  addEventListener(type: "install" | "activate", listener: (event: Waitable) => void): void;
  addEventListener(type: "fetch", listener: (event: FetchEvent) => void): void;
};

const scope = self as unknown as Scope;
/** 読み込むページが応えないときに諦めるまで。開いていないリンクの要求を待ち続けない */
const REPLY_TIMEOUT_MS = 60_000;
const UNAVAILABLE: HttpReply = { status: 504, headers: {}, body: new Uint8Array() };

let appOrigin: Promise<string> | null = null;
const readAppOrigin = (): Promise<string> => {
  appOrigin ??= scope
    .fetch("/config.json", { cache: "no-store" })
    .then(async (response) => editorPageConfigSchema.parse(await response.json()).app_origin)
    .catch((error: unknown) => {
      appOrigin = null;
      throw error;
    });
  return appOrigin;
};

function relay(linkId: string, message: Omit<RelayedRequest, "type" | "id">): Promise<HttpReply> {
  const id = newTokenSecret();
  const channel = new BroadcastChannel(requestChannel(linkId));
  return new Promise<HttpReply>((resolve) => {
    const done = (reply: HttpReply): void => {
      clearTimeout(timer);
      channel.close();
      resolve(reply);
    };
    const timer = setTimeout(() => done(UNAVAILABLE), REPLY_TIMEOUT_MS);
    channel.onmessage = (event: MessageEvent<RelayedResponse | RelayedRequest>) => {
      const data = event.data;
      if (data.type === "response" && data.id === id) done({ status: data.status, headers: data.headers, body: new Uint8Array(data.body) });
    };
    channel.postMessage({ type: "request", id, ...message } satisfies RelayedRequest);
  });
}

async function respond(request: Request, target: { readonly linkId: string; readonly path: string }): Promise<Response> {
  const cacheName = staticCacheName(request.method, target.path);
  const cacheKey = `${scope.location.origin}/__static__${target.path}`;
  if (cacheName !== null) {
    const kept = await caches.open(cacheName).then((cache) => cache.match(cacheKey));
    if (kept !== undefined) return kept;
  }
  const body = request.method === "GET" || request.method === "HEAD" ? new ArrayBuffer(0) : await request.arrayBuffer();
  const reply = await relay(target.linkId, { head: relayHead(request.method, target.path, request.headers), body });
  const parts = browserResponse(reply, target, scope.location.origin, await readAppOrigin());
  const response = new Response(parts.body as BodyInit | null, { status: parts.status, headers: parts.headers });
  if (cacheName !== null && parts.status === 200) {
    const cache = await caches.open(cacheName);
    await cache.put(cacheKey, response.clone());
    // 版の変わった code-server の古い静的なファイルは消す
    for (const name of await caches.keys()) if (name.startsWith(STATIC_CACHE_PREFIX) && name !== cacheName) await caches.delete(name);
  }
  return response;
}

scope.addEventListener("install", (event) => event.waitUntil(scope.skipWaiting()));
scope.addEventListener("activate", (event) => event.waitUntil(scope.clients.claim()));
scope.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== scope.location.origin) return;
  const target = workbenchTarget(url.pathname, url.search);
  if (target !== null) event.respondWith(respond(event.request, target));
});
