import { vi } from "vitest";

// 拡張機能の API の代わり。Chrome の帯の「キャンセル」のように、本物の Chromium の e2e から起こせないことを起こす

/** 偽の Chrome は待たせずに答えるので、既定の 50 ミリ秒を待たずに確かめ直す */
export const settled = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { interval: 1 });

type Listener = (...args: never[]) => unknown;
/** chrome.* のイベント 1 つ。`fire` で起こし、聞いている側の返り値を返す */
export function fakeEvent() {
  const listeners = new Set<Listener>();
  return {
    addListener: (added: Listener) => void listeners.add(added),
    removeListener: (removed: Listener) => void listeners.delete(removed),
    fire: (...args: unknown[]) => [...listeners].map((listener) => (listener as (...given: unknown[]) => unknown)(...args)),
  };
}

export type SessionRule = { id: number; condition: { tabIds?: number[] } };

/** background.ts を動かせるだけの Chrome。`state.open` はつなぐ前から開いているタブと URL、`shown` は守りを掛けた後に開いているページの URL、`childOf` は守りを掛けると見つかる埋め込み、`silent` はページが答えないタブ、`blocked` は開けない URL とその誤り。`cookies` は Chrome が持つ Cookie。`patterns` は足してある許可、`rules` は前に動いたときに残った規則 */
export function fakeChrome({ patterns = [], rules = [] }: { patterns?: string[]; rules?: SessionRule[] } = {}) {
  const state = { patterns, rules, registered: [] as { matches?: string[] }[], attached: new Set<number>(), badges: new Map<number, string>(), windows: 0, awake: 0, closed: [] as number[], commands: [] as [number, string][], nextTab: 7, open: new Map<number, string>(), shown: new Map<number, string>(), childOf: undefined as { tab: number; session: string; url: string } | undefined, silent: new Set<number>(), blocked: new Map<unknown, string>(), moved: [] as [number, string][], cookies: [] as object[] };
  const events = {
    installed: fakeEvent(),
    message: fakeEvent(),
    connected: fakeEvent(),
    added: fakeEvent(),
    removed: fakeEvent(),
    cdp: fakeEvent(),
    detached: fakeEvent(),
    tabRemoved: fakeEvent(),
    tabUpdated: fakeEvent(),
    opened: fakeEvent(),
    committed: fakeEvent(),
    navigationFailed: fakeEvent(),
    windowRemoved: fakeEvent(),
  };
  const done = () => Promise.resolve();
  const chrome = {
    i18n: { getMessage: (key: string) => key },
    runtime: { onInstalled: events.installed, onMessage: events.message, onConnect: events.connected, getPlatformInfo: () => Promise.resolve(void state.awake++) },
    permissions: { onAdded: events.added, onRemoved: events.removed, getAll: () => Promise.resolve({ origins: state.patterns }) },
    scripting: { executeScript: done, unregisterContentScripts: done, registerContentScripts: (scripts: { matches?: string[] }[]) => Promise.resolve(state.registered.push(...scripts)) },
    declarativeNetRequest: {
      ResourceType: { MAIN_FRAME: "main_frame", XMLHTTPREQUEST: "xmlhttprequest" },
      getSessionRules: () => Promise.resolve(state.rules),
      updateSessionRules: ({ addRules }: { addRules: SessionRule[] }) => Promise.resolve(void (state.rules = addRules)),
    },
    debugger: {
      onEvent: events.cdp,
      onDetach: events.detached,
      attach: ({ tabId }: { tabId: number }) => Promise.resolve(void state.attached.add(tabId)),
      detach: ({ tabId }: { tabId: number }) => Promise.resolve(void state.attached.delete(tabId)),
      sendCommand: ({ tabId, sessionId }: { tabId: number; sessionId?: string }, method: string, params?: Record<string, unknown>) => {
        state.commands.push([tabId, method]);
        const child = state.childOf;
        if (method === "Target.setAutoAttach" && sessionId === undefined && child?.tab === tabId) events.cdp.fire({ tabId }, "Target.attachedToTarget", { sessionId: child.session, targetInfo: { type: "iframe" } });
        const url = sessionId === undefined ? (state.shown.get(tabId) ?? state.open.get(tabId) ?? "about:blank") : child!.url;
        if (method === "Page.getFrameTree") return Promise.resolve({ frameTree: { frame: { url } } });
        if (method === "Page.navigate") return Promise.resolve({ errorText: state.blocked.get(params?.["url"]) });
        if (method === "Storage.getCookies") return Promise.resolve({ cookies: state.cookies });
        if (method !== "Runtime.evaluate") return Promise.resolve({});
        return state.silent.has(tabId) ? new Promise(() => undefined) : Promise.resolve({ result: { value: { origin: new URL(url).origin, marked: false } } });
      },
      getTargets: () => Promise.resolve([...state.open].map(([tabId, url]) => ({ tabId, url, title: "" }))),
    },
    tabs: {
      TAB_ID_NONE: -1,
      query: () => Promise.resolve([...state.open.keys()].map((id) => ({ id }))),
      onRemoved: events.tabRemoved,
      onUpdated: events.tabUpdated,
      create: () => Promise.resolve({ id: state.nextTab++ }),
      get: () => Promise.resolve({ windowId: 1 }),
      update: (tabId: number, { url }: { url: string }) => Promise.resolve(void state.moved.push([tabId, url])),
      remove: (tabId: number) => Promise.resolve(void state.closed.push(tabId)),
    },
    webNavigation: { onCreatedNavigationTarget: events.opened, onCommitted: events.committed, onErrorOccurred: events.navigationFailed },
    windows: { onRemoved: events.windowRemoved, create: () => Promise.resolve({ id: ++state.windows }), remove: done },
    action: {
      setBadgeText: ({ tabId, text }: { tabId: number; text: string }) => Promise.resolve(void state.badges.set(tabId, text)),
      setTitle: done,
      setBadgeBackgroundColor: done,
      setBadgeTextColor: done,
    },
  };
  /** `origin` のページか窓から、名前 `name` でつなぐ。`received` に届いた通を集める */
  const connect = (origin: string, name = "") => {
    const [message, closed] = [fakeEvent(), fakeEvent()];
    const received: Record<string, unknown>[] = [];
    events.connected.fire({ name, sender: { origin, tab: { id: 1 } }, onMessage: message, onDisconnect: closed, postMessage: (body: Record<string, unknown>) => void received.push(body), disconnect: () => undefined });
    return { received, send: (body: unknown) => void message.fire(body), close: () => void closed.fire() };
  };
  vi.stubGlobal("chrome", chrome);
  return { state, events, connect };
}
