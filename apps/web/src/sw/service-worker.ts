import { webConfigSchema } from "@nd-factory/contracts/web-config";
import { type IDBPDatabase, openDB } from "idb";
import { CACHE_PREFIX, classifyRequest, nextConfigSeq, pickNewestConfig, saveConfig } from "./cache-rules.ts";
import type { NoticeReply, NoticeRequest } from "./notice-messages.ts";

// フロントの殻と設定の値だけを保存する Service Worker。開いているタブには読み込んだ版の 1 揃いを返し続け（#12 の決定 2）、
// フロント（update.ts）が切り替えを頼んだときだけ、どのタブの受け持ちも一度にこの版へ移す

// 通知（Web Push）も受け、開いているページの一覧に行が出てから出す。押したら、開いているページで通知の指すページを開く

// ビルドが埋め込む、事前に保存する一覧と版
declare const __PRECACHE__: string[];
declare const __VERSION__: string;

type Waitable = { waitUntil(done: Promise<unknown>): void };
// 対応しないブラウザーには無い
type RouteAdder = { addRoutes?(rule: { condition: { requestMethod: string }; source: "network" }): Promise<void> };
// 開いているタブかアプリの窓
type OpenWindow = {
  id: string;
  frameType: string;
  visibilityState: DocumentVisibilityState;
  focused: boolean;
  postMessage(message: NoticeRequest, transfer?: Transferable[]): void;
  focus(): Promise<unknown>;
};
type Scope = {
  location: { origin: string };
  fetch: typeof fetch;
  skipWaiting(): Promise<void>;
  clients: {
    claim(): Promise<void>;
    openWindow(url: string): Promise<unknown>;
    matchAll(filter: { type: "window"; includeUncontrolled: boolean }): Promise<readonly OpenWindow[]>;
  };
  registration: {
    showNotification(title: string, options: NotificationOptions): Promise<void>;
    getNotifications(filter: { tag: string }): Promise<readonly { close(): void }[]>;
  };
  addEventListener(type: "install", listener: (event: Waitable & RouteAdder) => void): void;
  addEventListener(type: "activate", listener: (event: Waitable) => void): void;
  addEventListener(type: "fetch", listener: (event: { request: Request; respondWith(r: Promise<Response>): void }) => void): void;
  addEventListener(type: "push", listener: (event: Waitable & { data: { json(): unknown } | null }) => void): void;
  addEventListener(type: "notificationclick", listener: (event: Waitable & { notification: { data: unknown; close(): void } }) => void): void;
  addEventListener(
    type: "message",
    listener: (event: Waitable & { data: unknown; source: { id: string } | null; ports: readonly { postMessage(m: unknown): void }[] }) => void,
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

// 一覧に行が出た返事を待つ上限。過ぎたら出す（前の版のページと、止められているタブは返事をしない）
const LISTED_MS = 5_000;
// 答えるまで進まない依頼の種類。一覧に行が出てから出し、人が閉じるまで残す
const ASKING_KINDS: ReadonlySet<string | undefined> = new Set(["approval", "question", "verification"]);

// 開いているタブとアプリの窓。最近前に出した順に並ぶ。ページの中の枠は除く
const openWindows = async (): Promise<OpenWindow[]> => (await sw.clients.matchAll({ type: "window", includeUncontrolled: true })).filter((w) => w.frameType !== "nested");

// 開いているページ（Client の ID）ごとの、タブの印。ID はページを読み込むたびに替わり、印は替わらない。Service Worker は止まるので端末に置く
const TABS_DB = "nd-notice-tabs";
async function withTabs<T>(use: (db: IDBPDatabase) => Promise<T>): Promise<T> {
  const db = await openDB(TABS_DB, 1, { upgrade: (made) => void made.createObjectStore("tabs") });
  try {
    return await use(db);
  } finally {
    db.close();
  }
}

// ページの印を残し、閉じたページの組を消す。開いたばかりのページの組を消さないよう、窓の一覧より先に組を読む
const keepTab = (client: string, tab: string): Promise<void> =>
  withTabs(async (db) => {
    await db.put("tabs", tab, client);
    const kept = await db.getAllKeys("tabs");
    const open = new Set((await openWindows()).map((w) => w.id));
    for (const id of kept) if (id !== client && !open.has(String(id))) await db.delete("tabs", id);
  });

// 印を読めなくても、通知は出し、押されたら開く
const tabOf = (client: string): Promise<string | undefined> => withTabs((db) => db.get("tabs", client) as Promise<string | undefined>).catch(() => undefined);

// 開いているページのすべてに一覧の読み直しを頼み、行が出た返事を待つ。見えているページがあれば、行が出たかはその返事だけで決める。
// 依頼がもう答えを待っていないことは、どのページの返事でも分かる。開いているページが無いか、上限を過ぎたら null
async function askListed(tag: string): Promise<NoticeReply | null> {
  const windows = await openWindows();
  const visible = windows.filter((w) => w.visibilityState === "visible");
  const awaited = visible.length > 0 ? visible : windows;
  if (windows.length === 0) return null;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), LISTED_MS);
    for (const page of windows) {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = ({ data }: MessageEvent<NoticeReply>) => {
        port1.close();
        if (data !== "closed" && !awaited.includes(page)) return;
        clearTimeout(timer);
        resolve(data);
      };
      page.postMessage({ type: "notice-listed", tag }, [port2]);
    }
  });
}

// 押したときに開く所と、通知を出したページ（Client の ID）と、そのタブの印
type NoticeData = { url?: string | undefined; client?: string | undefined; tab?: string | undefined };
type Pushed = { title?: string; body?: string; url?: string; tag?: string; kind?: string };

// 届いたら必ず 1 つ出す（出さないと、ブラウザーが購読を取り消す）。題は送る側が決めた依頼の題（「承認: …」）で、前の版の送り手は持たない。
// tag は依頼の ID で、同じ依頼の送り直しは 1 つにまとまり、答えたページがこの tag で閉じる。
// 送った後に答えられた依頼も出し、すぐ閉じる。人が閉じるまで残す指定は、対応しないブラウザーは読み飛ばす。
// 確かめの依頼は前の依頼と同じ tag で置き換わるので、置き換えるときも鳴らす
async function showNotice({ title, body, url, tag, kind }: Pushed): Promise<void> {
  const asking = ASKING_KINDS.has(kind);
  const listed = asking && tag !== undefined ? await askListed(tag) : null;
  // 返事の有無によらず、出す時点で人が見ているページを、出したページとして覚える
  const windows = await openWindows();
  const client = (windows.find((w) => w.focused) ?? windows.find((w) => w.visibilityState === "visible") ?? windows[0])?.id;
  const data: NoticeData = { url, client, tab: client === undefined ? undefined : await tabOf(client) };
  await sw.registration.showNotification(title ?? "nd-factory", { body, tag, data, icon: "/icon.svg", ...(asking ? { requireInteraction: true } : {}), ...(kind === "mfa_request" ? { renotify: true } : {}) });
  if (listed === "closed" && tag !== undefined) for (const shown of await sw.registration.getNotifications({ tag })) shown.close();
}

sw.addEventListener("push", (event) => event.waitUntil(showNotice((event.data?.json() ?? {}) as Pushed)));

// 通知を出したページ、読み込み直した同じタブ、見えているページ、最近前に出したページの順に前に出してみて、フロントの中の移動で開かせる
// （読み込み直すと、書きかけの入力を失う）。1 つも無いか、どれも前に出せないときだけ新しく開く
async function openNotice(url: string, { client, tab }: NoticeData): Promise<void> {
  const windows = await openWindows();
  const tabs = tab === undefined ? [] : await Promise.all(windows.map((w) => tabOf(w.id)));
  const ordered = [windows.filter((w) => w.id === client), windows.filter((_, i) => tab !== undefined && tabs[i] === tab), windows.filter((w) => w.visibilityState === "visible"), windows];
  for (const page of new Set(ordered.flat())) {
    try {
      await page.focus();
    } catch {
      // 探してから前に出すまでに閉じられた
      continue;
    }
    return page.postMessage({ type: "notice-open", url });
  }
  await sw.clients.openWindow(url);
}

sw.addEventListener("notificationclick", (event) => {
  const { notification } = event;
  notification.close();
  // 前の版が出した通知は、開く所の文字列だけを持つ
  const data: NoticeData = typeof notification.data === "string" ? { url: notification.data } : ((notification.data ?? {}) as NoticeData);
  const url = new URL(data.url ?? "/", sw.location.origin);
  if (url.origin === sw.location.origin) event.waitUntil(openNotice(url.href, data));
});

sw.addEventListener("message", (event) => {
  const data = event.data as { type?: unknown; value?: unknown; tab?: unknown } | null;
  if (data?.type === "activate") {
    asked = true;
    return event.waitUntil(sw.skipWaiting());
  }
  if (data?.type === "notice-tab" && typeof data.tab === "string" && event.source !== null) return event.waitUntil(keepTab(event.source.id, data.tab));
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
