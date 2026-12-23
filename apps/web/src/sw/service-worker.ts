import { webConfigSchema } from "@nd-factory/contracts/web-config";
import { CACHE_PREFIX, classifyRequest, nextConfigSeq, pickNewestConfig, saveConfig } from "./cache-rules.ts";

// フロントの殻と設定の値だけを保存する Service Worker。開いているタブには読み込んだ版の 1 揃いを返し続け（#12 の決定 2）、
// フロント（update.ts）が切り替えを頼んだときだけ、どのタブの受け持ちも一度にこの版へ移す

// 通知（Web Push）も受けて出し、押したら通知の指すページを開く

// ビルドが埋め込む、事前に保存する一覧と版
declare const __PRECACHE__: string[];
declare const __VERSION__: string;

type Waitable = { waitUntil(done: Promise<unknown>): void };
// 対応しないブラウザーには無い
type RouteAdder = { addRoutes?(rule: { condition: { requestMethod: string }; source: "network" }): Promise<void> };
type Scope = {
  location: { origin: string };
  fetch: typeof fetch;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void>; openWindow(url: string): Promise<unknown> };
  registration: { showNotification(title: string, options: NotificationOptions): Promise<void> };
  addEventListener(type: "install", listener: (event: Waitable & RouteAdder) => void): void;
  addEventListener(type: "activate", listener: (event: Waitable) => void): void;
  addEventListener(type: "fetch", listener: (event: { request: Request; respondWith(r: Promise<Response>): void }) => void): void;
  addEventListener(type: "push", listener: (event: Waitable & { data: { json(): unknown } | null }) => void): void;
  addEventListener(type: "notificationclick", listener: (event: Waitable & { notification: { data: unknown; close(): void } }) => void): void;
  addEventListener(
    type: "message",
    listener: (event: Waitable & { data: unknown; ports: readonly { postMessage(m: unknown): void }[] }) => void,
  ): void;
};

const sw = self as unknown as Scope;
const CURRENT = `${CACHE_PREFIX}${__VERSION__}`;
const PRECACHE = new Set(__PRECACHE__);
const CONFIG_PATH = "/config.json";
// 設定の値の応答を待つ上限。待つ間は次の版が有効になれないので、過ぎたら保存した値を使う
const CONFIG_MS = 5_000;

const shellCaches = async () => (await caches.keys()).filter((name) => name.startsWith(CACHE_PREFIX));

// ネットワークから設定を読み、形が合えば番号を付けて保存する。番号は読み出しを始める前に取る
async function readConfig(): Promise<{ response: Response | null; valid: boolean }> {
  const seq = await nextConfigSeq();
  try {
    const response = await sw.fetch(CONFIG_PATH, { cache: "no-store", signal: AbortSignal.timeout(CONFIG_MS) });
    if (!response.ok) return { response, valid: false };
    const value: unknown = await response.clone().json();
    await saveConfig(CURRENT, value, seq);
    return { response, valid: webConfigSchema.safeParse(value).success };
  } catch {
    return { response: null, valid: false };
  }
}

async function install(): Promise<void> {
  const cache = await caches.open(CURRENT);
  await cache.addAll(__PRECACHE__.map((path) => new Request(path, { cache: "reload" })));
  if ((await readConfig()).valid) return;
  // 以前はオフラインで開けた端末を、使える設定の値が無いまま新しい版へ切り替えない
  const olds = (await shellCaches()).filter((name) => name !== CURRENT);
  let saved = false;
  for (const name of olds) saved ||= (await (await caches.open(name)).match(CONFIG_PATH)) !== undefined;
  if (saved && (await pickNewestConfig(olds)) === null) throw new Error("設定の値を引き継げない");
}

// 待つ間に旧い版が読み直した値も引き継ぐので、写すのは activate で行う
let asked = false;
async function activate(): Promise<void> {
  const names = await shellCaches();
  const best = await pickNewestConfig(names);
  if (best !== null) await saveConfig(CURRENT, await best.response.json(), best.seq === 0 ? null : best.seq);
  for (const name of names) if (name !== CURRENT) await caches.delete(name);
  // 初回の訪問のように受け持ちの無いタブも、切り替えにそろえる
  if (asked) await sw.clients.claim();
}

async function fromCache(path: string, request: Request): Promise<Response> {
  const saved = await (await caches.open(CURRENT)).match(path);
  return saved ?? sw.fetch(request);
}

async function config(): Promise<Response> {
  const read = await readConfig();
  if (read.valid) return read.response!;
  const saved = await (await caches.open(CURRENT)).match(CONFIG_PATH);
  return saved ?? read.response ?? Response.error();
}

sw.addEventListener("install", (event) => {
  // API の要求（POST）を、この Service Worker に通さない。次の版の skipWaiting と fetch のイベントが重なると、
  // Chrome は切り替えを止めたままにし、頼み直しても要求が途絶えても進まない。足せなくても、動きは変わらない
  event.addRoutes?.({ condition: { requestMethod: "POST" }, source: "network" }).catch(() => {});
  event.waitUntil(install());
});
sw.addEventListener("activate", (event) => event.waitUntil(activate()));

sw.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  const kind = classifyRequest({ url, mode: request.mode, method: request.method }, PRECACHE, sw.location.origin);
  if (kind === "shell") event.respondWith(fromCache("/index.html", request));
  else if (kind === "asset") event.respondWith(fromCache(url.pathname, request));
  else if (kind === "config") event.respondWith(config());
});

// 届いたら必ず 1 つ出す（出さないと、ブラウザーが購読を取り消す）。題は送る側が決めた依頼の題（「承認: …」）で、前の版の送り手は持たない。
// tag は依頼の ID で、同じ依頼の送り直しは 1 つにまとまり、答えたページがこの tag で閉じる。
// 答えるまで進まない承認の依頼と質問と検証依頼だけは、人が閉じるまで残す（対応しないブラウザーは読み飛ばす）
sw.addEventListener("push", (event) => {
  const { title, body, url, tag, kind } = (event.data?.json() ?? {}) as { title?: string; body?: string; url?: string; tag?: string; kind?: string };
  event.waitUntil(
    sw.registration.showNotification(title ?? "nd-factory", { body, tag, data: url, icon: "/icon.svg", ...(kind === "approval" || kind === "question" || kind === "verification" ? { requireInteraction: true } : {}) }),
  );
});

// 新しいタブで開く（依頼は「承認待ち・問い合わせ」のその行の詳細）。開いているタブを移すと、書きかけの入力を失う
sw.addEventListener("notificationclick", (event) => {
  const { notification } = event;
  notification.close();
  const url = new URL(typeof notification.data === "string" ? notification.data : "/", sw.location.origin);
  if (url.origin === sw.location.origin) event.waitUntil(sw.clients.openWindow(url.href));
});

sw.addEventListener("message", (event) => {
  const data = event.data as { type?: unknown; value?: unknown } | null;
  if (data?.type === "activate") {
    asked = true;
    return event.waitUntil(sw.skipWaiting());
  }
  const [port] = event.ports;
  if (data?.type !== "config" || port === undefined) return;
  event.waitUntil(
    (async () => {
      await saveConfig(CURRENT, data.value, null);
      // 保存があることを確かめてから「保存した」と返す
      if ((await (await caches.open(CURRENT)).match(CONFIG_PATH)) !== undefined) port.postMessage("saved");
    })(),
  );
});
