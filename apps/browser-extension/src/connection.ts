import { type BrowserEvent, type BrowserReply, type BrowserRequest, type ConnectionAnswer, type ConnectionRequest } from "@nd-factory/contracts/browser-extension";
import { showOperating } from "./badge.ts";
import { canOpen, GUARD_REMOVERS, holdsLocked, isLocked, type Locked, type Look, LOOK, opensRefused, rulesOf } from "./guard.ts";
import { addedOrigins } from "./origin.ts";
import { allow, isAllowed } from "./ranges.ts";
import { askScope } from "./scope-window.ts";
import { serial } from "./serial.ts";

// 足した nd-factory のページ 1 つとの接続。開いているどのタブも操作に加え、頼みを chrome.debugger へ渡す。本人が開いた nd-factory のページだけは外す（docs/nd-factory/detail/browser-extension.md の「拡張機能の中の接続」）。
// 相手にするページは同時に 1 つで、接続は Service Worker のメモリだけが持つ。止まれば切れたことになり、次に動いたときに片付ける

type Params = Record<string, unknown>;
/** タブの中の CDP のセッション。タブそのものは null */
type Session = string | null;
/** `checked` は、守りを掛け終えて中のページを確かめたか、外れたとき（`settle`）に解ける */
type Child = { readonly parent: Session; readonly attached: Params; readonly checked: Promise<void>; readonly settle: () => void };
type Tab = {
  /** 守りがそろい、操作してよいか */
  ready: boolean;
  /** 操作に加え終えたら解ける。加えられなければ投げる */
  adopted: Promise<void>;
  /** 相手が Target.setAutoAttach で、中の埋め込みの知らせを求めたセッション。値は、止めたまま渡すか */
  readonly watched: Map<Session, boolean>;
  /** 相手が `<領域>.enable` で頼んだ領域。セッションごとに持つ */
  readonly enabled: Map<Session, Set<string>>;
  readonly children: Map<string, Child>;
  /** 答えを待っている撮影の数 */
  capturing: number;
  /** 相手が、スクリーンキャストを頼んでいるか */
  casting: boolean;
};
type Connection = {
  readonly id: ConnectionRequest["connection_id"];
  readonly page: chrome.runtime.Port;
  readonly origin: string;
  /** 本人が許すのを待つ asking、許した後に開いているタブを集める gathering、頼みを受ける open */
  phase: "asking" | "gathering" | "open";
  /** AI が開くと言ったオリジン。フロントの帯に出すだけで、範囲を決めない */
  readonly asked: Set<string>;
  /** nd-factory のオリジン。足したものと、印で見分けたものと、つないでいる間に外したもの */
  readonly factories: Set<string>;
  /** 今足してある nd-factory のオリジン。要求に印が付くので、AI のために開いたタブで開ける */
  added: readonly string[];
  /** AI のために開いたタブと、そこから開いたタブ。閉じるまで残し、操作の外に出ても印を付ける。ほかは本人のタブで、nd-factory を開いたら操作をやめて本人に返す */
  readonly made: Set<number>;
  readonly tabs: Map<number, Tab>;
  readonly ended: AbortController;
  /** 届いた connect を、1 つずつ扱う */
  readonly admit: (origins: string[]) => Promise<void>;
};
type Reason = Extract<ConnectionAnswer, { type: "nd-extension:disconnected" }>["reason"];
type Refusal = Extract<BrowserReply, { ok: false }>;

/** 操作しているタブの中の、別のプロセスの埋め込みと Worker。止めておき、守りを掛けてから動かす */
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "iframe" }, { type: "worker" }] };
/** 守りのために、拡張機能がどのセッションでも有効にする領域（`protect`）。相手が頼むまで、知らせを送らない。ほかの領域の知らせは、相手が頼んだときにしか Chrome から来ない */
const GUARD_DOMAINS = new Set(["Network", "Page"]);
/** 撮影の間だけ頼むスクリーンキャスト（タブの動画）。描かせるためだけのもので、使わないので小さくする */
const CAST = { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16 };
/** Chrome は、30 秒なにも起きない Service Worker を止める */
const KEEP_AWAKE_MS = 20_000;
/** つなぐときに、開いているタブを集めるのを待つ長さ。答えないタブは、答えたときに加わる */
const GATHER_MS = 5_000;
/** 通信を止める規則で止まった移動の誤り */
const BLOCKED = "net::ERR_BLOCKED_BY_CLIENT";

let current: Connection | undefined;
const watchers = new Set<() => void>();

const readyTabs = (connection: Connection) => [...connection.tabs].flatMap(([id, { ready }]) => (ready ? [id] : []));
/** タブで操作させないオリジン。`tabId` を省くと本人のタブとして扱う。拡張機能自身のページからは、守りを外せる */
const lockedOf = ({ factories, added, made }: Connection, tabId?: number): Locked => ({ origins: [location.origin, ...factories], opened: tabId !== undefined && made.has(tabId) ? added : [] });
/** AI のために開くタブで操作させないオリジン */
const lockedInMade = (connection: Connection): Locked => ({ ...lockedOf(connection), opened: connection.added });
export const isConnected = (): boolean => current !== undefined;
/** 接続が変わるたびに `changed` を呼ぶ。返した関数でやめる */
export function watchConnection(changed: () => void): () => void {
  watchers.add(changed);
  return () => void watchers.delete(changed);
}
const tellWatchers = () => watchers.forEach((changed) => changed());

const post = (page: chrome.runtime.Port, answer: ConnectionAnswer) => {
  try {
    page.postMessage(answer);
  } catch {
    // ページが閉じた。切る処理は onDisconnect が始める
  }
};
/** タブの増減と CDP の知らせ。開いているタブを集めている間は、まだ相手に見せない */
const emit = (connection: Connection, event: BrowserEvent) => connection.phase === "open" && post(connection.page, { type: "nd-extension:event", connection_id: connection.id, event });
function tellScope(connection: Connection): void {
  if (connection.phase === "open") post(connection.page, { type: "nd-extension:scope", connection_id: connection.id, origins: [...connection.asked], tab_count: readyTabs(connection).length });
}

const cdp = async (tabId: number, session: Session, method: string, params: Params = {}): Promise<Params> =>
  ((await chrome.debugger.sendCommand(session === null ? { tabId } : { tabId, sessionId: session }, method, params)) ?? {}) as Params;
const ignore = () => undefined;

/** 印を付ける規則と通信を止める規則を、今の接続とそろえる */
const applyRules = serial(async () => {
  const before = await chrome.declarativeNetRequest.getSessionRules();
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: before.map(({ id }) => id),
    addRules: current ? rulesOf(current.id, { origins: [...current.factories], opened: current.added }, { operated: [...current.tabs.keys()], made: [...current.made] }) : [],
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
  tellWatchers();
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

/** タブを操作の外に出す。タブは閉じず、ふだんのタブに戻し終えたら解ける */
async function lose(connection: Connection, tabId: number): Promise<void> {
  const tab = connection.tabs.get(tabId);
  if (tab === undefined) return;
  connection.tabs.delete(tabId);
  if (tab.ready) {
    emit(connection, { event: "tab_closed", tab: tabId });
    tellScope(connection);
  }
  await release([tabId]);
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

/** セッションの中に、操作させないページが無いことを確かめる。守りを掛ける前に開いたページは、規則に掛からない */
async function assertUnlocked(connection: Connection, tabId: number, session: Session): Promise<void> {
  const { frameTree } = await cdp(tabId, session, "Page.getFrameTree");
  if (holdsLocked(frameTree as Parameters<typeof holdsLocked>[0], lockedOf(connection, tabId))) throw new Error("the tab shows an nd-factory page");
}
async function assertNotFactory(connection: Connection, tabId: number): Promise<void> {
  await assertUnlocked(connection, tabId, null);
  const { result } = await cdp(tabId, null, "Runtime.evaluate", { expression: LOOK, awaitPromise: true, returnByValue: true });
  const look = (result as { value?: Look } | undefined)?.value;
  // 見ている間にページが移った
  if (look === undefined) throw new Error("the page is gone");
  if (look.marked) connection.factories.add(look.origin);
  if (isLocked(look.origin, lockedOf(connection, tabId))) throw new Error("the tab shows an nd-factory page");
}

/** タブを操作に加える。もう加えていれば、それを待つ。加えられなければ、ふだんのタブに戻して投げる */
function adopt(connection: Connection, tabId: number): Promise<void> {
  const before = connection.tabs.get(tabId);
  if (before !== undefined) return before.adopted;
  const tab: Tab = { ready: false, adopted: Promise.resolve(), watched: new Map(), enabled: new Map(), children: new Map(), capturing: 0, casting: false };
  connection.tabs.set(tabId, tab);
  return (tab.adopted = guardTab(connection, tabId, tab));
}
async function guardTab(connection: Connection, tabId: number, tab: Tab): Promise<void> {
  try {
    await applyRules();
    await chrome.debugger.attach({ tabId }, "1.3");
    await protect(tabId, null);
    // 中の埋め込みの埋め込みも、待つ間に加わる
    for (const { checked } of tab.children.values()) await checked;
    await assertNotFactory(connection, tabId);
    const view = await viewOf(tabId);
    if (connection.tabs.get(tabId) !== tab || current !== connection) throw new Error("the tab is gone");
    tab.ready = true;
    emit(connection, { event: "tab_opened", ...view });
    tellScope(connection);
    void paint(tabId);
  } catch (error) {
    void lose(connection, tabId);
    throw error;
  }
}
/** 操作の外にあるタブが `url` へ移った。操作してよければ加える */
async function consider(connection: Connection, tabId: number, url: string): Promise<void> {
  // 加えている途中のタブが移ると、加えられずに終わることがある
  await connection.tabs.get(tabId)?.adopted.catch(ignore);
  if (current === connection && canOpen(url, lockedOf(connection, tabId))) await adopt(connection, tabId);
}
/** 開いているタブをすべて加える。眠っているタブは起こさず、本人が開いたときに加える */
async function gather(connection: Connection): Promise<void> {
  const [awake, targets] = await Promise.all([chrome.tabs.query({ discarded: false }), chrome.debugger.getTargets()]);
  const ids = new Set(awake.map(({ id }) => id));
  const adopting = targets.flatMap(({ tabId, url }) => (tabId !== undefined && ids.has(tabId) && canOpen(url, lockedOf(connection)) ? [adopt(connection, tabId)] : []));
  await Promise.race([Promise.allSettled(adopting), new Promise((resolve) => setTimeout(resolve, GATHER_MS))]);
}

/** 空のタブを、本人が見ているタブを替えずに、つないだページが今ある窓に開く。タブを足せないアプリの窓なら、Chrome がふつうの窓に開く */
async function openBlank({ page }: Connection): Promise<number> {
  const { windowId } = await chrome.tabs.get(page.sender!.tab!.id!);
  return (await chrome.tabs.create({ url: "about:blank", active: false, windowId })).id!;
}

/** スクリーンショットを撮る。Chrome は裏のタブを描かず、撮影が返らないので、撮る間だけスクリーンキャストも頼んで描かせる。タブは前に出さない（e2e/screenshot.spec.ts） */
async function capture(tabId: number, tab: Tab, params: Params): Promise<Params> {
  // Chrome は届いた順に始めるので、スクリーンキャストの答えは待たない。相手が頼んだものには触らない
  if (++tab.capturing === 1 && !tab.casting) void cdp(tabId, null, "Page.startScreencast", CAST).catch(ignore);
  try {
    return await cdp(tabId, null, "Page.captureScreenshot", params);
  } finally {
    if (--tab.capturing === 0 && !tab.casting) void cdp(tabId, null, "Page.stopScreencast").catch(ignore);
  }
}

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
  // 本人が許すまでは、空のタブも開かない
  if (connection.phase !== "open") return refusal("origin");
  if (request.op === "tabs") return { ok: true, tabs: await Promise.all(readyTabs(connection).map(viewOf)) };
  if (request.op === "open") return await openTab(connection, request.url);
  const tab = connection.tabs.get(request.tab);
  if (tab?.ready !== true) return refusal("tab");
  if (request.op === "command") return await command(connection, tab, request);
  await chrome.tabs.remove(request.tab);
  return { ok: true };
}

/** AI のためにタブを開き、操作に加えてから `url` へ移す。移せなければタブを閉じて投げる */
async function openTab(connection: Connection, url: string): Promise<BrowserReply> {
  if (!canOpen(url, lockedInMade(connection))) return refusal("origin");
  const tab = await openBlank(connection);
  connection.made.add(tab);
  try {
    await adopt(connection, tab);
    if (url !== "about:blank") {
      const { errorText } = await cdp(tab, null, "Page.navigate", { url });
      if (typeof errorText === "string") throw new Error(errorText);
    }
  } catch (error) {
    void chrome.tabs.remove(tab).catch(ignore);
    throw error;
  }
  return { ok: true, tab };
}

/** 操作に加えたタブへ、CDP の命令 1 つを送る */
async function command(connection: Connection, tab: Tab, { tab: tabId, session, method, params }: Extract<BrowserRequest, { op: "command" }>): Promise<BrowserReply> {
  if (!isKnown(tab, session)) return refusal("tab");
  if (opensRefused(method, params, lockedOf(connection, tabId))) return refusal("origin");
  if (method === "Target.setAutoAttach") {
    watchChildren(connection, tabId, tab, session, params);
    return { ok: true, result: {} };
  }
  noteAsked(tab, session, method);
  if (GUARD_REMOVERS.has(method)) return { ok: true, result: {} };
  const result = await (session === null && method === "Page.captureScreenshot" ? capture(tabId, tab, params) : cdp(tabId, session, method, params));
  // 待つ間に操作の外に出たタブの中身は渡さない
  return connection.tabs.get(tabId) === tab ? { ok: true, result } : refusal("tab");
}

/** 相手が頼んだ領域とスクリーンキャストを覚える。有効にした直後の知らせは答えより先に来るので、Chrome へ送る前に呼ぶ */
function noteAsked(tab: Tab, session: Session, method: string): void {
  const [domain = "", action] = method.split(".");
  if (action === "enable") tab.enabled.set(session, new Set(tab.enabled.get(session)).add(domain));
  if (action === "disable") tab.enabled.get(session)?.delete(domain);
  if (method === "Page.startScreencast") tab.casting = true;
  if (method === "Page.stopScreencast") tab.casting = false;
}

// ---- 埋め込み。守りを掛けるために拡張機能がいつもつなぎ、相手には、求められたときにだけ見せる ----

const childrenOf = (tab: Tab, session: Session) => [...tab.children].filter(([, { parent }]) => parent === session);
/** 相手に見せたセッションか */
function isKnown(tab: Tab, session: Session): boolean {
  if (session === null) return true;
  const child = tab.children.get(session);
  return child !== undefined && tab.watched.has(child.parent);
}
/** 相手が頼んだ知らせか。Target の知らせは、相手の Target.setAutoAttach で決まる */
function isAsked(tab: Tab, session: Session, method: string): boolean {
  if (method === "Target.attachedToTarget" || method === "Target.detachedFromTarget") return tab.watched.has(session);
  // 撮影のために拡張機能が頼んだスクリーンキャストは渡さない
  if (method === "Page.screencastFrame" && !tab.casting) return false;
  const domain = method.split(".")[0]!;
  return !GUARD_DOMAINS.has(domain) || tab.enabled.get(session)?.has(domain) === true;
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
  // Worker はページを持たず、守りの命令の一部を受けない。埋め込みに掛けられないか、操作させないページなら、タブごと操作の外に出す
  protect(tabId, session)
    .then(() => (isFrame ? assertUnlocked(connection, tabId, session) : undefined))
    .catch(() => {
      if (isFrame && tab.children.has(session)) void lose(connection, tabId);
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
  // 規則をくぐって開いた。守りを掛ける前に始まった移動は、規則に当たらない
  if (method === "Page.frameNavigated" && isLocked((params["frame"] as { url: string }).url, lockedOf(connection, tabId))) return void lose(connection, tabId);
  const shown = tab.ready && isKnown(tab, session);
  if (method === "Target.attachedToTarget") addChild(connection, tabId, tab, session, params);
  if (shown && isAsked(tab, session, method)) emit(connection, { event: "cdp", tab: tabId, session, method, params });
  if (method === "Target.detachedFromTarget") {
    tab.children.get(params["sessionId"] as string)?.settle();
    tab.children.delete(params["sessionId"] as string);
    tab.watched.delete(params["sessionId"] as string);
    tab.enabled.delete(params["sessionId"] as string);
  }
});

chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  if (current === undefined || tabId === undefined || !current.tabs.has(tabId)) return;
  if (reason === "canceled_by_user") end(current, "banner");
  else void lose(current, tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  if (current === undefined) return;
  current.made.delete(tabId);
  void lose(current, tabId);
});
// Chrome は、タブが別のページへ移ると印を消す
chrome.tabs.onUpdated.addListener((tabId) => void (current?.tabs.get(tabId)?.ready && paint(tabId)));

// 本人が開いたタブと、操作の外から戻ったタブ
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, url }) => {
  if (current === undefined || current.phase === "asking" || frameId !== 0 || current.tabs.get(tabId)?.ready) return;
  void consider(current, tabId, url).catch(ignore);
});
// 操作しているタブから開いた新しいタブ。空のまま開いたものはここで加え、ほかは、ページが開いたときに加わる
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId, url }) => {
  if (current === undefined) return;
  // 元のタブから中を操作できるので、加わる前から印を付ける
  if (current.made.has(sourceTabId)) {
    current.made.add(tabId);
    void applyRules();
  }
  if (current.tabs.has(sourceTabId) && (url === "" || url === "about:blank")) void adopt(current, tabId).catch(ignore);
});
/** 規則が nd-factory への移動を止めた。印で止めたなら、印の付かない応答も止める。本人のタブなら、操作をやめてから開き直す */
async function handBack(connection: Connection, tabId: number, url: string): Promise<void> {
  connection.factories.add(new URL(url).origin);
  if (connection.made.has(tabId)) return applyRules();
  await lose(connection, tabId);
  await chrome.tabs.update(tabId, { url });
}
chrome.webNavigation.onErrorOccurred.addListener(({ tabId, frameId, url, error }) => {
  if (current === undefined || !current.tabs.has(tabId) || frameId !== 0 || error !== BLOCKED || !/^https?:/.test(url)) return;
  void handBack(current, tabId, url).catch(ignore);
});

const keepAwake = () => void chrome.runtime.getPlatformInfo();

// ---- ページからの頼み ----

/** 足してある nd-factory を覚える。外したものは、印が付かなくなるので、切れるまで操作させない */
function setAdded(connection: Connection, added: readonly string[]): void {
  connection.added = added;
  for (const origin of added) connection.factories.add(origin);
}

/** 頼みを受ける。まだ許していなければ、拡張機能の窓で「すべてのサイト」を本人に聞き、開いているタブを集める */
async function admit(connection: Connection, asked: string[]): Promise<void> {
  await cleaned.catch(ignore);
  const { origin: page, ended } = connection;
  const added = await addedOrigins();
  // 許可を外した後も、開いたままのページにはスクリプトが残る
  if (!added.includes(page)) return end(connection, "failed");
  setAdded(connection, added);
  if (connection.phase === "asking") {
    if (!(await isAllowed(page))) {
      const agreed = await askScope({ page }, ended.signal);
      if (ended.signal.aborted) return;
      if (!agreed) return end(connection, "refused");
      await allow(page);
    }
    if (ended.signal.aborted) return;
    connection.phase = "gathering";
    await gather(connection);
    if (ended.signal.aborted) return;
    connection.phase = "open";
  }
  for (const origin of asked) if (!isLocked(origin, lockedInMade(connection))) connection.asked.add(origin);
  tellScope(connection);
}

function connect(page: chrome.runtime.Port, origin: string, { connection_id, origins }: Extract<ConnectionRequest, { type: "nd-extension:connect" }>): void {
  if (current !== undefined && (current.page !== page || current.id !== connection_id)) return post(page, { type: "nd-extension:disconnected", connection_id, reason: "busy" });
  if (current === undefined) {
    const made: Connection = { id: connection_id, page, origin, phase: "asking", asked: new Set(), factories: new Set(), added: [], made: new Set(), tabs: new Map(), ended: new AbortController(), admit: serial((asked) => admit(made, asked)) };
    current = made;
    tellWatchers();
    const timer = setInterval(keepAwake, KEEP_AWAKE_MS);
    made.ended.signal.addEventListener("abort", () => clearInterval(timer));
  }
  const connection = current;
  connection.admit(origins).catch((error: unknown) => {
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

/** 足した nd-factory のオリジンが変わった。相手のページを外したら切り、ほかは、操作させなくなったページのタブを操作の外に出す */
export async function addedChanged(): Promise<void> {
  const connection = current;
  if (connection === undefined) return;
  const added = await addedOrigins();
  if (!added.includes(connection.origin)) return end(connection, "failed");
  setAdded(connection, added);
  for (const tabId of readyTabs(connection)) void assertUnlocked(connection, tabId, null).catch(() => lose(connection, tabId));
  await applyRules();
}
