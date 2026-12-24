import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isProtected, judge, withoutCookie } from "../src/guard.ts";
import { fakeChrome } from "./fake-chrome.ts";

// 接続のうち、本物の Chromium の e2e（e2e/guard.spec.ts）から起こせないところ

const ND = "https://nd.example.com";
const STAGING = "https://staging.example.com";
const OTHER = "https://other.example.com";
const connection_id = "bcn_01935b4e-7c2a-7d10-8f3e-000000000001";
/** 初めに開くタブは、許したサイトが nd-factory かを確かめるもので、閉じる */
const [PROBE, TAB] = [6, 7];

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  vi.resetModules();
});
afterEach(async () => {
  vi.useRealTimers();
  // 切った後の片付けが、偽の Chrome を外す前に終わるようにする
  await new Promise((resolve) => setTimeout(resolve));
  vi.unstubAllGlobals();
});

/** 足した nd-factory のページからつなぎ、窓で許して、タブを 1 つ開く */
async function connected() {
  const chrome = fakeChrome({ patterns: [`${ND}:443/*`] });
  await import("../src/background.ts");
  const page = chrome.connect(ND);
  page.send({ type: "nd-extension:connect", connection_id, origins: [STAGING] });
  await vi.waitFor(() => expect(chrome.state.windows).toBe(1));
  chrome.connect(location.origin, "scope").send(true);
  await vi.waitFor(() => expect(page.received).toEqual([{ type: "nd-extension:scope", connection_id, origins: [STAGING], tab_count: 0 }]));
  page.send({ type: "nd-extension:command", connection_id, channel: 1, request: { op: "open", url: "about:blank" } });
  await vi.waitFor(() => expect(page.received.at(-1)).toMatchObject({ channel: 1, reply: { ok: true, tab: TAB } }));
  await vi.waitFor(() => expect(chrome.state.badges.get(TAB)).toBe("AI"));
  expect([...chrome.state.attached, ...chrome.state.grouped]).toEqual([TAB, TAB]);
  expect(chrome.state.closed.splice(0)).toEqual([PROBE]);
  return { ...chrome, page };
}
const clean = ({ state }: Pick<ReturnType<typeof fakeChrome>, "state">) =>
  vi.waitFor(() => expect({ attached: state.attached.size, grouped: state.grouped.size, badge: state.badges.get(TAB), rules: state.rules }).toEqual({ attached: 0, grouped: 0, badge: "", rules: [] }));

describe("接続", () => {
  it("Chrome の帯の「キャンセル」で切れ、印と規則が消える", async () => {
    const chrome = await connected();
    chrome.events.detached.fire({ tabId: TAB }, "canceled_by_user");
    expect(chrome.page.received.at(-1)).toEqual({ type: "nd-extension:disconnected", connection_id, reason: "banner" });
    await clean(chrome);
  });

  it("タブが閉じて外れただけなら、つながったまま、タブが減ったことを知らせる", async () => {
    const { events, page } = await connected();
    events.detached.fire({ tabId: TAB }, "target_closed");
    expect(page.received.slice(-2)).toEqual([
      { type: "nd-extension:event", connection_id, event: { event: "tab_closed", tab: TAB } },
      { type: "nd-extension:scope", connection_id, origins: [STAGING], tab_count: 0 },
    ]);
  });

  it.each([
    ["許していないオリジンのページ", "Page.frameNavigated", { frame: { url: `${OTHER}/secret` } }],
    ["Service Worker が返したページ", "Network.responseReceived", { type: "Document", response: { url: STAGING, fromServiceWorker: true } }],
  ])("規則をくぐって%sが開いたら、知らせを渡さずにタブを閉じる", async (_name, method, params) => {
    const { state, events, page } = await connected();
    events.cdp.fire({ tabId: TAB }, method, params);
    expect(state.closed).toEqual([TAB]);
    expect(page.received.at(-1)).toMatchObject({ type: "nd-extension:scope", tab_count: 0 });
    expect(JSON.stringify(page.received)).not.toContain(method);
  });

  it("操作しているタブから開いた新しいタブは、守りを掛けてから開き直すまで、相手に見せない", async () => {
    const { state, events, page } = await connected();
    const [popup, before] = [8, page.received.length];
    events.opened.fire({ sourceTabId: TAB, tabId: popup, url: `${STAGING}/opened` });
    events.cdp.fire({ tabId: popup }, "Page.loadEventFired", {});
    await vi.waitFor(() => expect(page.received.slice(before)).toMatchObject([{ event: { event: "tab_opened", tab: popup } }, { tab_count: 2 }]));
    const sent = state.commands.filter(([tab]) => tab === popup).map(([, method]) => method);
    expect(sent.indexOf("Page.navigate")).toBeGreaterThan(sent.indexOf("Network.setBypassServiceWorker"));
  });

  it.each([
    ["許していないオリジン", `${OTHER}/secret`],
    ["GitHub", "https://github.com/settings"],
    ["足した nd-factory", `${ND}/sessions`],
  ])("空のまま開いた新しいタブが、守りを掛け終える前に%sへ移っていたら、相手に見せずに閉じる", async (_name, url) => {
    const { state, events, page } = await connected();
    const [popup, before] = [8, page.received.length];
    state.shown = url;
    events.opened.fire({ sourceTabId: TAB, tabId: popup, url: "" });
    await vi.waitFor(() => expect(state.closed).toEqual([popup]));
    await vi.waitFor(() => expect(state.attached).toEqual(new Set([TAB])));
    expect(page.received.slice(before)).toEqual([]);
  });

  it("新しいタブに前からある別のプロセスの埋め込みが、許していないオリジンなら、相手に見せずに閉じる", async () => {
    const { state, events, page } = await connected();
    const [popup, before] = [8, page.received.length];
    state.shownIn.set("child", `${OTHER}/frame`);
    state.childOf = { tab: popup, session: "child" };
    events.opened.fire({ sourceTabId: TAB, tabId: popup, url: "" });
    await vi.waitFor(() => expect(state.closed).toContain(popup));
    expect(page.received.slice(before)).toEqual([]);
  });

  it("つないでいる間に、許したサイトを nd-factory として足すと切れる", async () => {
    const chrome = await connected();
    chrome.state.patterns = [...chrome.state.patterns, `${STAGING}:443/*`];
    chrome.events.added.fire({ origins: [] });
    await vi.waitFor(() => expect(chrome.page.received.at(-1)).toMatchObject({ type: "nd-extension:disconnected", reason: "failed" }));
    await clean(chrome);
  });

  it("前の Service Worker が切らずに止まったら、次に動いたときに残りを片付ける", async () => {
    const chrome = fakeChrome({ rules: [{ id: 1, condition: { tabIds: [TAB] } }, { id: 2, condition: { tabIds: [-1] } }] });
    chrome.state.attached.add(TAB);
    chrome.state.grouped.add(TAB);
    await import("../src/background.ts");
    await clean(chrome);
    expect([...chrome.state.badges.keys()]).toEqual([TAB]);
  });

  it("つないでいる間だけ、Service Worker が止まる 30 秒より短い間隔で Chrome を呼ぶ", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { state, page } = await connected();
    vi.advanceTimersByTime(29_000);
    expect(state.awake).toBeGreaterThan(0);
    page.send({ type: "nd-extension:disconnect", connection_id });
    const before = state.awake;
    vi.advanceTimersByTime(120_000);
    expect(state.awake).toBe(before);
  });

  it("足していないオリジンのページは、つなぐことも署名を受けることもできず、拡張機能の窓も名乗れない", async () => {
    const chrome = fakeChrome({ patterns: [`${ND}:443/*`, "https://*/*"] });
    await import("../src/background.ts");
    const page = chrome.connect("https://evil.example.com", "scope");
    page.send(true);
    page.send({ type: "nd-extension:signature-request", connection_id, challenge: "c".repeat(43) });
    page.send({ type: "nd-extension:connect", connection_id, origins: [STAGING] });
    await vi.waitFor(() => expect(page.received.at(-1)).toMatchObject({ type: "nd-extension:disconnected", reason: "failed" }));
    expect(page.received.some(({ type }) => type === "nd-extension:signature")).toBe(false);
    expect(chrome.state.windows).toBe(0);
  });
});

describe("判定", () => {
  it.each([ND, "https://github.com", "https://gist.github.com", "https://github.com:8443", "https://staging.example.com."])("%s は許せない", (origin) => {
    expect(isProtected(origin, [ND])).toBe(true);
  });
  it.each([STAGING, `${ND}:8443`, "https://notgithub.com", "https://github.com.example.com"])("%s は許せる", (origin) => {
    expect(isProtected(origin, [ND])).toBe(false);
  });

  it.each([
    ["印の規則で止まった", { errorText: "net::ERR_BLOCKED_BY_CLIENT", url: `${STAGING}/` }, "nd-factory"],
    ["どこで止まったか分からない", { errorText: "net::ERR_BLOCKED_BY_CLIENT" }, "nd-factory"],
    ["よそへの転送で止まった", { errorText: "net::ERR_BLOCKED_BY_CLIENT", url: OTHER }, "other"],
    ["開いた", { status: 200 }, "other"],
    ["`/` の無いサイト", { status: 404 }, "other"],
    ["403 を返した", { status: 403 }, "unknown"],
    ["503 を返した", { status: 503 }, "unknown"],
    ["つながらない", { errorText: "net::ERR_CONNECTION_REFUSED" }, "unknown"],
    ["応答が分からない", {}, "unknown"],
  ])("確かめるタブの結果: %s（%o）は %s", (_name, seen, kind) => {
    expect(judge(STAGING, seen)).toBe(kind);
  });

  it("Cookie の載る知らせを渡さず、渡さない知らせを待つ印も消す", () => {
    for (const method of ["Network.requestWillBeSentExtraInfo", "Network.responseReceivedExtraInfo", "Network.webSocketWillSendHandshakeRequest", "Network.webSocketHandshakeResponseReceived"]) expect(withoutCookie(method, {}), method).toBeNull();
    expect(withoutCookie("Network.responseReceived", { requestId: "1", hasExtraInfo: true })).toEqual({ requestId: "1", hasExtraInfo: false });
    expect(withoutCookie("Page.loadEventFired", { timestamp: 1 })).toEqual({ timestamp: 1 });
  });
});
