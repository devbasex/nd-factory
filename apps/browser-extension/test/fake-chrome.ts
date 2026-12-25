import { vi } from "vitest";

// 拡張機能の API の代わり。Chrome の帯の「キャンセル」のように、本物の Chromium の e2e から起こせないことを起こす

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

/** background.ts を動かせるだけの Chrome。`state.shown` は開いているページの URL、`shownIn` は埋め込みのセッションごとの URL、`childOf` は守りを掛けると見つかる埋め込み。`patterns` は足してある許可、`rules` は前に動いたときに残った規則 */
export function fakeChrome({ patterns = [], rules = [] }: { patterns?: string[]; rules?: SessionRule[] } = {}) {
  const state = { patterns, rules, registered: [] as { matches?: string[] }[], attached: new Set<number>(), grouped: new Set<number>(), badges: new Map<number, string>(), windows: 0, awake: 0, closed: [] as number[], commands: [] as [number, string][], nextTab: 6, shown: "about:blank", shownIn: new Map<string, string>(), childOf: undefined as { tab: number; session: string } | undefined };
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
    windowRemoved: fakeEvent(),
  };
  const done = () => Promise.resolve();
  const chrome = {
    i18n: { getMessage: (key: string) => key },
    runtime: { onInstalled: events.installed, onMessage: events.message, onConnect: events.connected, getPlatformInfo: () => Promise.resolve(void state.awake++) },
    permissions: { onAdded: events.added, onRemoved: events.removed, getAll: () => Promise.resolve({ origins: state.patterns }) },
    scripting: { executeScript: done, unregisterContentScripts: done, registerContentScripts: (scripts: { matches?: string[] }[]) => Promise.resolve(state.registered.push(...scripts)) },
    declarativeNetRequest: {
      ResourceType: { MAIN_FRAME: "main_frame" },
      getSessionRules: () => Promise.resolve(state.rules),
      updateSessionRules: ({ addRules }: { addRules: SessionRule[] }) => Promise.resolve(void (state.rules = addRules)),
    },
    debugger: {
      onEvent: events.cdp,
      onDetach: events.detached,
      attach: ({ tabId }: { tabId: number }) => Promise.resolve(void state.attached.add(tabId)),
      detach: ({ tabId }: { tabId: number }) => Promise.resolve(void state.attached.delete(tabId)),
      sendCommand: ({ tabId, sessionId }: { tabId: number; sessionId?: string }, method: string) => {
        state.commands.push([tabId, method]);
        const child = state.childOf;
        if (method === "Target.setAutoAttach" && sessionId === undefined && child?.tab === tabId) events.cdp.fire({ tabId }, "Target.attachedToTarget", { sessionId: child.session, targetInfo: { type: "iframe" } });
        if (method === "Page.navigate") events.cdp.fire({ tabId }, "Network.responseReceived", { type: "Document", requestId: "1", response: { status: 200 } });
        return Promise.resolve(method === "Page.getFrameTree" ? { frameTree: { frame: { url: state.shownIn.get(sessionId ?? "") ?? state.shown } } } : {});
      },
      getTargets: () => Promise.resolve([]),
    },
    tabs: {
      TAB_ID_NONE: -1,
      query: () => Promise.resolve([]),
      onRemoved: events.tabRemoved,
      onUpdated: events.tabUpdated,
      create: () => Promise.resolve({ id: state.nextTab++ }),
      get: () => Promise.resolve({ groupId: -1, windowId: 1 }),
      group: ({ tabIds }: { tabIds: number[] }) => Promise.resolve(state.grouped.add(tabIds[0]!).size),
      ungroup: (tabId: number) => Promise.resolve(void state.grouped.delete(tabId)),
      remove: (tabId: number) => Promise.resolve(void state.closed.push(tabId)),
    },
    tabGroups: { TAB_GROUP_ID_NONE: -1, update: done },
    webNavigation: { onCreatedNavigationTarget: events.opened },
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
