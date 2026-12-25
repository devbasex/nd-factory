import { type BrowserEvent, type BrowserReply, type BrowserRequest, type ConnectionAnswer, type ConnectionRequest } from "@nd-factory/contracts/browser-extension";
import { showOperating } from "./badge.ts";
import { canOpen, dropsFiles, holdsStray, isProtected, isStray, judge, type Probe, rulesOf, withoutCookie } from "./guard.ts";
import { addedOrigins } from "./origin.ts";
import { allowedRange, allowRange } from "./ranges.ts";
import { askScope } from "./scope-window.ts";
import { serial } from "./serial.ts";

// 足した nd-factory のページ 1 つとの接続。頼みを 1 つずつ判定して chrome.debugger へ渡す（docs/nd-factory/detail/browser-extension.md の「拡張機能の中の接続」）。
// 相手にするページは同時に 1 つで、接続は Service Worker のメモリだけが持つ。止まれば切れたことになり、次に動いたときに片付ける

type Params = Record<string, unknown>;
/** タブの中の CDP のセッション。タブそのものは null */
type Session = string | null;
/** `checked` は、守りを掛け終えて中のページを確かめたか、外れたとき（`settle`）に解ける */
type Child = { readonly parent: Session; readonly attached: Params; readonly checked: Promise<void>; readonly settle: () => void };
type Tab = {
  /** 守りがそろい、操作してよいか */
  ready: boolean;
  /** nd-factory かを確かめるためだけのタブなら、そのオリジン。相手には見せない */
  readonly probing?: string;
  /** 相手が Target.setAutoAttach で、中の埋め込みの知らせを求めたセッション。値は、止めたまま渡すか */
  readonly watched: Map<Session, boolean>;
  readonly children: Map<string, Child>;
};
type Connection = {
  readonly id: ConnectionRequest["connection_id"];
  readonly page: chrome.runtime.Port;
  readonly origin: string;
  /** 本人が許したオリジン。nd-factory と見分けたら外す */
  readonly allowed: Set<string>;
  /** `allowed` のうち、nd-factory でないと確かめ、開いてよいオリジン */
  readonly scope: Set<string>;
  /** 足していないが、`/` の印で nd-factory と見分けたオリジン */
  readonly found: Set<string>;
  readonly tabs: Map<number, Tab>;
  readonly ended: AbortController;
  /** 頼まれた範囲を、1 つずつ確かめる */
  readonly widen: (origins: string[]) => Promise<void>;
};
type Reason = Extract<ConnectionAnswer, { type: "nd-extension:disconnected" }>["reason"];
type Refusal = Extract<BrowserReply, { ok: false }>;

const GROUP = { title: "nd-factory", color: "blue" } as const;
/** 操作しているタブの中の、別のプロセスの埋め込みと Worker。止めておき、守りを掛けてから動かす */
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "iframe" }, { type: "worker" }] };
/** Chrome は、30 秒なにも起きない Service Worker を止める */
const KEEP_AWAKE_MS = 20_000;
/** nd-factory かを確かめるときに、応答を待つ長さ */
const PROBE_MS = 10_000;

let current: Connection | undefined;
const watchers = new Set<() => void>();

/** アイコンの窓に出す、今の接続。つないでいなければ null */
export type ConnectionView = { origins: string[]; tabs: number } | null;
const readyTabs = (connection: Connection) => [...connection.tabs].flatMap(([id, { ready }]) => (ready ? [id] : []));
export const connectionView = (): ConnectionView => (current ? { origins: [...current.allowed], tabs: readyTabs(current).length } : null);
/** 接続が変わるたびに `changed` を呼ぶ。返した関数でやめる */
export function watchConnection(changed: () => void): () => void {
  watchers.add(changed);
  return () => void watchers.delete(changed);
}

const post = (page: chrome.runtime.Port, answer: ConnectionAnswer) => {
  try {
    page.postMessage(answer);
  } catch {
    // ページが閉じた。切る処理は onDisconnect が始める
  }
};
const emit = (connection: Connection, event: BrowserEvent) => post(connection.page, { type: "nd-extension:event", connection_id: connection.id, event });
function tellScope(connection: Connection): void {
  post(connection.page, { type: "nd-extension:scope", connection_id: connection.id, origins: [...connection.allowed], tab_count: readyTabs(connection).length });
  for (const changed of watchers) changed();
}

const cdp = async (tabId: number, session: Session, method: string, params: Params = {}): Promise<Params> =>
  ((await chrome.debugger.sendCommand(session === null ? { tabId } : { tabId, sessionId: session }, method, params)) ?? {}) as Params;
const ignore = () => undefined;

const operated = (connection: Connection) => [...connection.tabs].flatMap(([id, { probing }]) => (probing === undefined ? [id] : []));
const probesOf = (connection: Connection) => [...connection.tabs].flatMap(([id, { probing }]) => (probing === undefined ? [] : [[id, probing] as const]));
/** 通信を止める規則を、今の接続とそろえる */
const applyRules = serial(async () => {
  const added = await addedOrigins();
  const before = await chrome.declarativeNetRequest.getSessionRules();
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: before.map(({ id }) => id),
    addRules: current ? rulesOf([...current.scope], [...added, ...current.found], operated(current), probesOf(current)) : [],
  });
});

/** アイコンの印を、今の接続とそろえる */
const paint = serial(async (tabId: number) => {
  // 閉じたタブには出せない
  await showOperating(tabId, current?.tabs.get(tabId)?.ready === true).catch(ignore);
});

/** 操作をやめたタブを、ふだんのタブに戻す。止める規則は、操作できなくなってから外す */
const release = serial(async (tabIds: number[]) => {
  await Promise.all(
    tabIds.map(async (tabId) => {
      await chrome.debugger.detach({ tabId }).catch(ignore);
      await chrome.tabs.ungroup(tabId).catch(ignore);
      await paint(tabId);
    }),
  );
  await applyRules();
});

/** 前に動いていた Service Worker が切らずに止まったときの残りを、止める規則から見つけて片付ける */
const cleaned = chrome.declarativeNetRequest.getSessionRules().then((rules) => release([...new Set(rules.flatMap(({ condition }) => condition.tabIds ?? []))].filter((id) => id !== chrome.tabs.TAB_ID_NONE)));

function end(connection: Connection, reason: Reason): void {
  if (current !== connection) return;
  current = undefined;
  connection.ended.abort();
  post(connection.page, { type: "nd-extension:disconnected", connection_id: connection.id, reason });
  for (const changed of watchers) changed();
  void release([...connection.tabs.keys()]);
}
/** 今の接続があれば切る */
export const disconnect = (reason: Reason): void => void (current && end(current, reason));

/** 接続が切れ、操作していたタブの片付けが済むまで待つ。つないでいなければ、すぐ解ける */
export async function settled(): Promise<void> {
  await cleaned.catch(ignore);
  for (;;) {
    // 切ったときの片付けの後に並ぶ。片付けの間に、またつながることがある
    await release([]);
    const connection = current;
    if (connection === undefined) return;
    await new Promise<unknown>((resolve) => connection.ended.signal.addEventListener("abort", resolve));
  }
}

/** タブを操作の外に出す */
function lose(connection: Connection, tabId: number): void {
  const tab = connection.tabs.get(tabId);
  if (tab === undefined) return;
  connection.tabs.delete(tabId);
  if (tab.ready) {
    emit(connection, { event: "tab_closed", tab: tabId });
    tellScope(connection);
  }
  void release([tabId]);
}
function closeTab(connection: Connection, tabId: number): void {
  lose(connection, tabId);
  void chrome.tabs.remove(tabId).catch(ignore);
}

/** セッションに守りを掛ける。Service Worker が返すページは通信が出ず、止める規則に当たらないので、使わせない */
const protect = (tabId: number, session: Session) =>
  Promise.all([
    cdp(tabId, session, "Network.enable"),
    cdp(tabId, session, "Network.setBypassServiceWorker", { bypass: true }),
    cdp(tabId, session, "Page.enable"),
    cdp(tabId, session, "Target.setAutoAttach", AUTO_ATTACH),
  ]);

const viewOf = async (tabId: number) => {
  const [{ frameTree }, targets] = await Promise.all([cdp(tabId, null, "Page.getFrameTree"), chrome.debugger.getTargets()]);
  return { tab: tabId, url: (frameTree as { frame: { url: string } }).frame.url, title: targets.find((target) => target.tabId === tabId)?.title ?? "" };
};

function assertHeld(connection: Connection, tabId: number, tab: Tab): void {
  if (connection.tabs.get(tabId) !== tab || current !== connection) throw new Error("the tab is gone");
}
/** タブを加え、守りを掛ける */
async function guardTab(connection: Connection, tabId: number, probing?: string): Promise<Tab> {
  const tab: Tab = { ready: false, watched: new Map(), children: new Map(), ...(probing === undefined ? {} : { probing }) };
  connection.tabs.set(tabId, tab);
  await applyRules();
  await chrome.debugger.attach({ tabId }, "1.3");
  await protect(tabId, null);
  assertHeld(connection, tabId, tab);
  return tab;
}
/** 守りを掛ける前に開いたページは、規則にも知らせにも掛からないので、掛けた後に中を見る */
async function assertNoStray(connection: Connection, tabId: number, session: Session): Promise<void> {
  const { frameTree } = await cdp(tabId, session, "Page.getFrameTree");
  if (holdsStray(frameTree as Parameters<typeof holdsStray>[0], connection.scope)) throw new Error("the tab shows a page out of the scope");
}

/** 空のタブを、本人が見ているタブを替えずに、つないだページが今ある窓に開く。タブを足せないアプリの窓なら、Chrome がふつうの窓に開く */
async function openBlank({ page }: Connection): Promise<number> {
  const { windowId } = await chrome.tabs.get(page.sender!.tab!.id!);
  return (await chrome.tabs.create({ url: "about:blank", active: false, windowId })).id!;
}

/** 新しいタブに守りを掛けてから `url` を開き、操作してよいタブに加える。`opener` は、開いた元のタブ。加えられなければ、閉じて投げる */
async function adopt(connection: Connection, tabId: number, url: string, opener = tabId): Promise<void> {
  try {
    const tab = await guardTab(connection, tabId);
    await group(connection, tabId, opener);
    if (url !== "about:blank") {
      const { errorText } = await cdp(tabId, null, "Page.navigate", { url });
      if (typeof errorText === "string") throw new Error(errorText);
    }
    // 中の埋め込みの埋め込みも、待つ間に加わる
    for (const { checked } of tab.children.values()) await checked;
    await assertNoStray(connection, tabId, null);
    const view = await viewOf(tabId);
    assertHeld(connection, tabId, tab);
    tab.ready = true;
    emit(connection, { event: "tab_opened", ...view });
    tellScope(connection);
    void paint(tabId);
  } catch (error) {
    closeTab(connection, tabId);
    throw error;
  }
}

/** 守りを掛けた空のタブで `origin` の `/` を開き、nd-factory かを見分ける。ページのスクリプトは動かさない */
async function probe(connection: Connection, origin: string): Promise<ReturnType<typeof judge>> {
  const tabId = await openBlank(connection);
  const seen: Probe = {};
  let requestId: unknown;
  const watch = (source: chrome.debugger.DebuggerSession, method: string, given?: object) => {
    const params = (given ?? {}) as Params;
    if (source.tabId !== tabId || params["type"] !== "Document" || (requestId ??= params["requestId"]) !== params["requestId"]) return;
    if (method === "Network.requestWillBeSent") seen.url = (params["request"] as { url: string }).url;
    if (method === "Network.responseReceived") seen.status = (params["response"] as { status: number }).status;
  };
  chrome.debugger.onEvent.addListener(watch);
  try {
    await guardTab(connection, tabId, origin);
    // 印を付ける前の版の応答が、キャッシュに残っていることがある
    await Promise.all([cdp(tabId, null, "Network.setCacheDisabled", { cacheDisabled: true }), cdp(tabId, null, "Emulation.setScriptExecutionDisabled", { value: true })]);
    const late = new Promise<Params>((resolve) => setTimeout(resolve, PROBE_MS, { errorText: "net::ERR_TIMED_OUT" }));
    const { errorText } = await Promise.race([cdp(tabId, null, "Page.navigate", { url: `${origin}/` }), late]);
    return judge(origin, { ...seen, errorText });
  } catch {
    return "unknown";
  } finally {
    chrome.debugger.onEvent.removeListener(watch);
    closeTab(connection, tabId);
  }
}
/** 許したオリジンのうち、まだ確かめていないものを確かめる。見分けられなかったものは開かせず、次に開くときにもう一度確かめる */
const check = serial(async (connection: Connection, origins: string[]) => {
  const { allowed, scope, found } = connection;
  const unchecked = origins.filter((origin) => allowed.has(origin) && !scope.has(origin));
  if (unchecked.length === 0) return;
  await Promise.all(
    unchecked.map(async (origin) => {
      const kind = await probe(connection, origin);
      if (kind === "other") scope.add(origin);
      if (kind === "nd-factory") {
        allowed.delete(origin);
        found.add(origin);
      }
    }),
  );
  await applyRules();
});
/** `url` を開いてよければ null、よくなければ断り */
async function refuseUrl(connection: Connection, url: unknown): Promise<Refusal | null> {
  const { allowed, scope } = connection;
  if (!canOpen(url, allowed)) return refusal("origin");
  if (canOpen(url, scope)) return null;
  const { origin } = new URL(url as string);
  await check(connection, [origin]);
  if (scope.has(origin)) return null;
  if (allowed.has(origin)) return { ok: false, error: "failed", message: `could not check whether ${origin} is an nd-factory: its top page did not answer normally` };
  if (current === connection) tellScope(connection);
  return refusal("origin");
}

/** `opener` のある窓の、接続専用のタブのグループに入れる。別の窓のグループに入れると、タブがその窓へ移る。グループは、中のタブが無くなると消える */
const group = serial(async (connection: Connection, tabId: number, opener: number) => {
  // 開いた元のタブは、もう閉じていることがある
  const { windowId } = await chrome.tabs.get(opener).catch(() => chrome.tabs.get(tabId));
  const others = await Promise.all(operated(connection).filter((id) => id !== tabId).map((id) => chrome.tabs.get(id).catch(ignore)));
  const groupId = others.find((other) => other?.windowId === windowId && other.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE)?.groupId;
  if (groupId !== undefined) return void (await chrome.tabs.group({ groupId, tabIds: [tabId] }));
  await chrome.tabGroups.update(await chrome.tabs.group({ createProperties: { windowId }, tabIds: [tabId] }), GROUP);
});

const refusal = (error: Refusal["error"]): Refusal => ({ ok: false, error });
/** chrome.debugger の誤りの文は、CDP の誤りの JSON */
function failure(error: unknown): Refusal {
  const raw = error instanceof Error ? error.message : String(error);
  let message = raw;
  try {
    message = String((JSON.parse(raw) as { message?: unknown }).message ?? raw);
  } catch {
    // JSON でなければ、そのまま渡す
  }
  return { ok: false, error: "failed", message: message.slice(0, 1_000) };
}

/** 頼み 1 つを判定し、許したものだけを行う */
async function perform(connection: Connection, request: BrowserRequest): Promise<BrowserReply> {
  const { allowed, tabs } = connection;
  // 本人が範囲を許すまでは、空のタブも開かない
  if (allowed.size === 0) return refusal("origin");
  if (request.op === "tabs") return { ok: true, tabs: await Promise.all(readyTabs(connection).map(viewOf)) };
  if (request.op === "open") {
    const refused = await refuseUrl(connection, request.url);
    if (refused !== null) return refused;
    const tab = await openBlank(connection);
    await adopt(connection, tab, request.url);
    return { ok: true, tab };
  }
  const tab = tabs.get(request.tab);
  if (tab?.ready !== true) return refusal("tab");
  if (request.op === "close") {
    await chrome.tabs.remove(request.tab);
    return { ok: true };
  }
  const { session, method, params } = request;
  if (!isKnown(tab, session)) return refusal("tab");
  if (dropsFiles(method, params)) return refusal("invalid");
  if (method === "Page.navigate") {
    const refused = await refuseUrl(connection, params["url"]);
    if (refused !== null) return refused;
    // 確かめる間に、操作の外に出ることがある
    if (tabs.get(request.tab) !== tab) return refusal("tab");
  }
  if (method === "Target.setAutoAttach") {
    watchChildren(connection, request.tab, tab, session, params);
    return { ok: true, result: {} };
  }
  const result = await cdp(request.tab, session, method, params);
  // 待つ間に操作の外に出たタブの中身は渡さない
  return tabs.get(request.tab) === tab ? { ok: true, result } : refusal("tab");
}

// ---- 埋め込み。守りを掛けるために拡張機能がいつもつなぎ、相手には、求められたときにだけ見せる ----

const childrenOf = (tab: Tab, session: Session) => [...tab.children].filter(([, { parent }]) => parent === session);
/** 相手に見せたセッションか */
function isKnown(tab: Tab, session: Session): boolean {
  if (session === null) return true;
  const child = tab.children.get(session);
  return child !== undefined && tab.watched.has(child.parent);
}
const resume = (tabId: number, session: string) => void cdp(tabId, session, "Runtime.runIfWaitingForDebugger").catch(ignore);

/** 相手の Target.setAutoAttach。Chrome には送らず、知らせるかどうかだけを替える */
function watchChildren(connection: Connection, tabId: number, tab: Tab, session: Session, params: Params): void {
  if (params["autoAttach"] === true) {
    const first = !tab.watched.has(session);
    tab.watched.set(session, params["waitForDebuggerOnStart"] === true);
    if (!first) return;
    for (const [, { attached }] of childrenOf(tab, session)) emit(connection, { event: "cdp", tab: tabId, session, method: "Target.attachedToTarget", params: { ...attached, waitingForDebugger: false } });
    return;
  }
  tab.watched.delete(session);
  for (const [child] of childrenOf(tab, session)) {
    // 次の相手が Runtime.enable を送ったときに、実行の場所の知らせがもう一度出るようにする
    void cdp(tabId, child, "Runtime.disable").catch(ignore);
    resume(tabId, child);
    watchChildren(connection, tabId, tab, child, {});
  }
}

/** 埋め込みか Worker が増えた */
function addChild(connection: Connection, tabId: number, tab: Tab, parent: Session, attached: Params): void {
  const session = attached["sessionId"] as string;
  let settle: () => void = ignore;
  const checked = new Promise<void>((resolve) => (settle = resolve));
  tab.children.set(session, { parent, attached, checked, settle });
  const isFrame = (attached["targetInfo"] as { type: string }).type === "iframe";
  // Worker はページを持たず、守りの命令の一部を受けない。埋め込みに掛けられないか、出ていてはならないページなら、タブごと閉じる
  protect(tabId, session)
    .then(() => (isFrame && tab.probing === undefined ? assertNoStray(connection, tabId, session) : undefined))
    .catch(() => {
      if (isFrame && tab.children.has(session)) closeTab(connection, tabId);
    })
    .finally(settle);
  if (tab.watched.get(parent) !== true) resume(tabId, session);
}

// ---- Chrome からの知らせ ----

chrome.debugger.onEvent.addListener(({ tabId, sessionId }, method, given) => {
  const connection = current;
  const tab = tabId === undefined ? undefined : connection?.tabs.get(tabId);
  if (connection === undefined || tabId === undefined || tab === undefined) return;
  const session = sessionId ?? null;
  const params = (given ?? {}) as Params;
  if (isStray(method, params, tab.probing === undefined ? connection.scope : new Set([tab.probing]))) return closeTab(connection, tabId);
  const shown = tab.ready && isKnown(tab, session);
  if (method === "Target.attachedToTarget") addChild(connection, tabId, tab, session, params);
  const isChildEvent = method === "Target.attachedToTarget" || method === "Target.detachedFromTarget";
  const visible = shown && (!isChildEvent || tab.watched.has(session)) ? withoutCookie(method, params) : null;
  if (visible !== null) emit(connection, { event: "cdp", tab: tabId, session, method, params: visible });
  if (method === "Target.detachedFromTarget") {
    tab.children.get(params["sessionId"] as string)?.settle();
    tab.children.delete(params["sessionId"] as string);
    tab.watched.delete(params["sessionId"] as string);
  }
});

chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  if (current === undefined || tabId === undefined || !current.tabs.has(tabId)) return;
  if (reason === "canceled_by_user") end(current, "banner");
  else lose(current, tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => void (current && lose(current, tabId)));
// Chrome は、タブが別のページへ移ると印を消す
chrome.tabs.onUpdated.addListener((tabId) => void (current?.tabs.get(tabId)?.ready && paint(tabId)));

// 操作しているタブから開いた新しいタブ。守りを掛ける前に読み込みを始めているので、許したオリジンなら、守りを掛けてから開き直す
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId, url }) => {
  if (!current?.tabs.has(sourceTabId)) return;
  const opened = url === "" ? "about:blank" : url;
  if (canOpen(opened, current.scope)) void adopt(current, tabId, opened, sourceTabId).catch(ignore);
  else void chrome.tabs.remove(tabId).catch(ignore);
});

const keepAwake = () => void chrome.runtime.getPlatformInfo();

// ---- ページからの頼み ----

/** 頼まれたオリジンを範囲に加える。前に許した分より広ければ、拡張機能の窓で本人に聞く */
async function widen(connection: Connection, asked: string[]): Promise<void> {
  await cleaned.catch(ignore);
  const { allowed, found, origin: page, ended } = connection;
  const added = await addedOrigins();
  // 許可を外した後も、開いたままのページにはスクリプトが残る
  if (!added.includes(page)) return end(connection, "failed");
  const locked = asked.filter((origin) => isProtected(origin, [...added, ...found]));
  const origins = asked.filter((origin) => !locked.includes(origin));
  const adding = allowed.size > 0;
  if (origins.length === 0) return adding ? tellScope(connection) : end(connection, "failed");
  const before = new Set([...(await allowedRange(page)), ...allowed]);
  if (!origins.every((origin) => before.has(origin))) {
    const agreed = await askScope({ page, origins, locked, adding }, ended.signal);
    if (ended.signal.aborted) return;
    if (!agreed) return adding ? tellScope(connection) : end(connection, "refused");
    await allowRange(page, origins);
  }
  if (ended.signal.aborted) return;
  for (const origin of origins) allowed.add(origin);
  await check(connection, origins);
  if (ended.signal.aborted) return;
  if (allowed.size === 0) return end(connection, "failed");
  tellScope(connection);
}

function connect(page: chrome.runtime.Port, origin: string, { connection_id, origins }: Extract<ConnectionRequest, { type: "nd-extension:connect" }>): void {
  if (current !== undefined && (current.page !== page || current.id !== connection_id)) return post(page, { type: "nd-extension:disconnected", connection_id, reason: "busy" });
  if (current === undefined) {
    const made: Connection = { id: connection_id, page, origin, allowed: new Set(), scope: new Set(), found: new Set(), tabs: new Map(), ended: new AbortController(), widen: serial((asked) => widen(made, asked)) };
    current = made;
    const timer = setInterval(keepAwake, KEEP_AWAKE_MS);
    made.ended.signal.addEventListener("abort", () => clearInterval(timer));
  }
  const connection = current;
  connection.widen(origins).catch((error: unknown) => {
    end(connection, "failed");
    // Chrome の拡張機能のエラーの一覧に残す
    throw error;
  });
}

/** つなぐ・頼む・切るの通を受ける。`origin` は、Chrome が知らせるページのオリジン */
export function receive(page: chrome.runtime.Port, origin: string, request: Exclude<ConnectionRequest, { type: "nd-extension:signature-request" }>): void {
  if (request.type === "nd-extension:connect") return connect(page, origin, request);
  const connection = current;
  // 前の接続から遅れて届いた通か、つないでいないページの通
  if (connection === undefined || connection.page !== page || connection.id !== request.connection_id) return;
  if (request.type === "nd-extension:disconnect") return end(connection, "page");
  const reply = (body: BrowserReply) => current === connection && post(page, { type: "nd-extension:reply", connection_id: connection.id, channel: request.channel, reply: body });
  perform(connection, request.request).then(reply, (error: unknown) => reply(failure(error)));
}

/** ページが閉じた */
export const pageClosed = (page: chrome.runtime.Port): void => void (current?.page === page && end(current, "page"));

/** 足した nd-factory のオリジンが変わった。相手のページを外したか、許した範囲を nd-factory として足したら切る */
export async function addedChanged(): Promise<void> {
  const connection = current;
  if (connection === undefined) return;
  const added = await addedOrigins();
  if (!added.includes(connection.origin) || [...connection.allowed].some((origin) => isProtected(origin, added))) return end(connection, "failed");
  await applyRules();
}
