// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canOpen, isLocked, type Locked } from "../src/guard.ts";
import { fakeChrome, settled } from "./fake-chrome.ts";

// 接続のうち、本物の Chromium の e2e（e2e/guard.spec.ts）から起こせないところ

const ND = "https://nd.example.com";
const STAGING = "https://staging.example.com";
const OTHER = "https://other.example.com";
const connection_id = "bcn_01935b4e-7c2a-7d10-8f3e-000000000001";
/** AI のために開くタブと、つなぐ前から開いている本人のタブ */
const [TAB, USER] = [7, 3];

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  vi.resetModules();
  // 拡張機能の自分のオリジン。許す窓の接続を、ページの接続と見分けるのに使う
  vi.stubGlobal("location", { origin: "chrome-extension://acme-test" });
});
afterEach(async () => {
  vi.useRealTimers();
  // 切った後の片付けが、偽の Chrome を外す前に終わるようにする
  await new Promise((resolve) => setTimeout(resolve));
  vi.unstubAllGlobals();
});

/** 足した nd-factory のページからつなぎ、窓で許して、タブを 1 つ開く */
async function connected(prepare: (state: ReturnType<typeof fakeChrome>["state"]) => unknown = () => undefined) {
  const chrome = fakeChrome({ patterns: [`${ND}:443/*`] });
  prepare(chrome.state);
  await import("../src/background.ts");
  const page = chrome.connect(ND);
  page.send({ type: "nd-extension:connect", connection_id, origins: [STAGING] });
  await settled(() => expect(chrome.state.windows).toBe(1));
  chrome.connect(location.origin, "scope").send(true);
  await settled(() => expect(page.received).toMatchObject([{ type: "nd-extension:scope", connection_id, origins: [STAGING] }]));
  page.send({ type: "nd-extension:command", connection_id, channel: 1, request: { op: "open", url: "about:blank" } });
  await settled(() => expect(page.received.at(-1)).toMatchObject({ channel: 1, reply: { ok: true, tab: TAB } }));
  await settled(() => expect(chrome.state.badges.get(TAB)).toBe("AI"));
  return { ...chrome, page };
}
const clean = ({ state }: Pick<ReturnType<typeof fakeChrome>, "state">) =>
  settled(() => expect({ attached: state.attached.size, badge: state.badges.get(TAB), rules: state.rules }).toEqual({ attached: 0, badge: "", rules: [] }));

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

  it("Network と Page の知らせは、相手が有効にするよう頼んだタブの、頼んだ領域のものだけを渡す", async () => {
    const { events, page, state } = await connected((given) => given.open.set(USER, OTHER));
    const fire = (tabId: number) => ["Network.requestWillBeSentExtraInfo", "Page.loadEventFired", "Runtime.consoleAPICalled"].forEach((method) => events.cdp.fire({ tabId }, method, {}));
    const passed = () => page.received.flatMap(({ event }) => ((event as { event?: string } | undefined)?.event === "cdp" ? [event] : []));
    fire(TAB);
    // 拡張機能が自分では有効にしない領域は、そのまま渡す
    expect(passed()).toMatchObject([{ tab: TAB, method: "Runtime.consoleAPICalled" }]);

    page.send({ type: "nd-extension:command", connection_id, channel: 2, request: { op: "command", tab: TAB, session: null, method: "Network.enable", params: {} } });
    await settled(() => expect(page.received.at(-1)).toMatchObject({ channel: 2, reply: { ok: true } }));
    fire(TAB);
    fire(USER);
    expect(passed().slice(1)).toMatchObject([
      { tab: TAB, method: "Network.requestWillBeSentExtraInfo" },
      { tab: TAB, method: "Runtime.consoleAPICalled" },
      { tab: USER, method: "Runtime.consoleAPICalled" },
    ]);

    // やめるよう頼むと知らせを止める。守りに要るので、Chrome へは送らない
    page.send({ type: "nd-extension:command", connection_id, channel: 3, request: { op: "command", tab: TAB, session: null, method: "Network.disable", params: {} } });
    await settled(() => expect(page.received.at(-1)).toMatchObject({ channel: 3, reply: { ok: true, result: {} } }));
    const before = passed().length;
    fire(TAB);
    expect(passed().slice(before)).toMatchObject([{ method: "Runtime.consoleAPICalled" }]);
    expect(state.commands).not.toContainEqual([TAB, "Network.disable"]);
  });

  it("本人のタブで規則をくぐって nd-factory のページが開いたら、知らせを渡さずに、タブを操作の外に出す。AI のために開いたタブは操作を続ける", async () => {
    const { state, events, page } = await connected((given) => given.open.set(USER, OTHER));
    for (const tabId of [TAB, USER]) events.cdp.fire({ tabId }, "Page.frameNavigated", { frame: { url: `${ND}/sessions` } });
    expect(page.received.at(-1)).toMatchObject({ type: "nd-extension:scope", tab_count: 1 });
    expect(JSON.stringify(page.received)).not.toContain("Page.frameNavigated");
    await settled(() => expect(state.attached).toEqual(new Set([TAB])));
    expect(state.closed).toEqual([]);
  });

  it("本人のタブから空のまま開いた新しいタブが、守りを掛け終える前に nd-factory へ移っていたら、相手に見せない", async () => {
    const { state, events, page } = await connected((given) => given.open.set(USER, OTHER));
    const [popup, before] = [8, page.received.length];
    state.shown.set(popup, `${ND}/sessions`);
    events.opened.fire({ sourceTabId: USER, tabId: popup, url: "" });
    await settled(() => expect(state.commands.some(([tab]) => tab === popup)).toBe(true));
    await settled(() => expect(state.attached).toEqual(new Set([TAB, USER])));
    expect(page.received.slice(before)).toEqual([]);
  });

  it("本人のタブに前からある別のプロセスの埋め込みが nd-factory なら、タブごと操作の外に置く", async () => {
    const { state } = await connected((given) => {
      given.open.set(USER, OTHER);
      given.childOf = { tab: USER, session: "child", url: `${ND}/frame` };
    });
    expect(state.commands.some(([tab]) => tab === USER)).toBe(true);
    expect(state.attached).toEqual(new Set([TAB]));
  });

  it("答えないタブがあっても、ほかのタブでつながる", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const pass = setInterval(() => vi.advanceTimersByTime(1_000));
    const { state } = await connected((given) => {
      given.open.set(USER, OTHER).set(4, STAGING);
      given.silent.add(USER);
    });
    clearInterval(pass);
    expect([state.badges.get(USER), state.badges.get(4)]).toEqual([undefined, "AI"]);
  });

  it("本人のタブでは、止めた nd-factory への移動を、操作をやめてから開き直す。AI のために開いたタブでは止めたままにする", async () => {
    const { state, events } = await connected((given) => given.open.set(USER, OTHER));
    const url = `${ND}/sessions`;
    for (const tabId of [TAB, USER]) events.navigationFailed.fire({ tabId, frameId: 0, url, error: "net::ERR_BLOCKED_BY_CLIENT" });
    await settled(() => expect(state.moved).toEqual([[USER, url]]));
    expect(state.attached).toEqual(new Set([TAB]));
  });

  it("つないでいる間に nd-factory を足すと、それを開いているタブだけが操作の外に出る", async () => {
    const { state, events, page } = await connected((given) => given.open.set(USER, OTHER));
    state.patterns = [...state.patterns, `${OTHER}:443/*`];
    events.added.fire({ origins: [] });
    await settled(() => expect(state.attached).toEqual(new Set([TAB])));
    expect(page.received.at(-1)).toMatchObject({ type: "nd-extension:scope", tab_count: 1 });
  });

  it("つないでいる間に足した nd-factory を外すと、要求に印が付かなくなるので、AI のために開いたタブも操作の外に出る", async () => {
    const { state, events } = await connected();
    const added = state.patterns;
    state.patterns = [...added, `${OTHER}:443/*`];
    events.added.fire({ origins: [] });
    state.shown.set(TAB, `${OTHER}/sessions`);
    await new Promise((resolve) => setTimeout(resolve));
    expect(state.attached).toEqual(new Set([TAB]));
    state.patterns = added;
    events.removed.fire({ origins: [] });
    await settled(() => expect(state.attached).toEqual(new Set()));
  });

  it("前の Service Worker が切らずに止まったら、次に動いたときに残りを片付ける", async () => {
    const chrome = fakeChrome({ rules: [{ id: 1, condition: { tabIds: [TAB] } }, { id: 2, condition: { tabIds: [-1] } }] });
    chrome.state.attached.add(TAB);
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

  it("撮影の間だけスクリーンキャストを頼む。その中身は相手に渡さず、相手が自分で頼んだものには触らない", async () => {
    const { events, page, state } = await connected();
    const shoot = async (channel: number, ...methods: string[]) => {
      state.commands.length = 0;
      methods.forEach((method, index) => page.send({ type: "nd-extension:command", connection_id, channel: channel + index, request: { op: "command", tab: TAB, session: null, method, params: {} } }));
      events.cdp.fire({ tabId: TAB }, "Page.screencastFrame", {});
      await settled(() => expect(page.received.filter(({ type, channel: given }) => type === "nd-extension:reply" && (given as number) >= channel)).toHaveLength(methods.length));
      return state.commands.map(([, method]) => method);
    };
    const frames = () => page.received.filter(({ event }) => (event as { method?: string } | undefined)?.method === "Page.screencastFrame").length;
    await shoot(2, "Page.enable");
    // 重なった撮影は、1 つのスクリーンキャストを分け合い、最後の 1 つが終わるまで止めない
    expect(await shoot(3, "Page.captureScreenshot", "Page.captureScreenshot")).toEqual(["Page.startScreencast", "Page.captureScreenshot", "Page.captureScreenshot", "Page.stopScreencast"]);
    expect(frames()).toBe(0);
    expect(await shoot(5, "Page.startScreencast", "Page.captureScreenshot")).toEqual(["Page.startScreencast", "Page.captureScreenshot"]);
    expect(frames()).toBe(1);
  });

  it("前の版で許したサイトの一覧は、「すべてのサイト」を許したことにせず、窓を出す", async () => {
    const { withDatabase } = await import("../src/database.ts");
    await withDatabase((db) => db.put("ranges", [STAGING], ND));
    expect((await connected()).state.windows).toBe(1);
  });

  it("足していないオリジンのページは、つなぐことも署名を受けることもできず、拡張機能の窓も名乗れない", async () => {
    const chrome = fakeChrome({ patterns: [`${ND}:443/*`, "https://*/*"] });
    await import("../src/background.ts");
    const page = chrome.connect("https://evil.example.com", "scope");
    page.send(true);
    page.send({ type: "nd-extension:signature-request", connection_id, challenge: "c".repeat(43) });
    page.send({ type: "nd-extension:connect", connection_id, origins: [STAGING] });
    await settled(() => expect(page.received.at(-1)).toMatchObject({ type: "nd-extension:disconnected", reason: "failed" }));
    expect(page.received.some(({ type }) => type === "nd-extension:signature")).toBe(false);
    expect(chrome.state.windows).toBe(0);
  });
});

describe("頼みの答え（現状固定）", () => {
  type Page = Awaited<ReturnType<typeof connected>>["page"];
  /** 頼み 1 つを送り、その答えを返す */
  const ask = async (page: Page, channel: number, request: Record<string, unknown>) => {
    page.send({ type: "nd-extension:command", connection_id, channel, request });
    const answer = () => page.received.find((given) => given["type"] === "nd-extension:reply" && given["channel"] === channel);
    await settled(() => expect(answer()).toBeDefined());
    return answer()!["reply"];
  };
  const command = (tab: number, method: string, params: Record<string, unknown> = {}, session: string | null = null) => ({ op: "command", tab, session, method, params });

  it("本人が許すまでは、空のタブも開かずに断る", async () => {
    const { state, connect } = fakeChrome({ patterns: [`${ND}:443/*`] });
    await import("../src/background.ts");
    const page = connect(ND);
    page.send({ type: "nd-extension:connect", connection_id, origins: [STAGING] });
    await settled(() => expect(state.windows).toBe(1));
    expect(await ask(page, 1, { op: "open", url: "about:blank" })).toEqual({ ok: false, error: "origin" });
    expect(state.nextTab).toBe(TAB);
  });

  it("タブの一覧・開く・閉じる", async () => {
    const { page, state } = await connected((given) => given.open.set(USER, OTHER));
    expect(await ask(page, 2, { op: "tabs" })).toMatchObject({ ok: true, tabs: expect.arrayContaining([expect.objectContaining({ tab: USER, url: OTHER }), expect.objectContaining({ tab: TAB, url: "about:blank" })]) });
    expect(await ask(page, 3, { op: "open", url: STAGING })).toEqual({ ok: true, tab: 8 });
    expect(state.commands).toContainEqual([8, "Page.navigate"]);
    expect(state.commands).not.toContainEqual([TAB, "Page.navigate"]);
    expect(await ask(page, 4, { op: "close", tab: 8 })).toEqual({ ok: true });
    expect(state.closed).toEqual([8]);
  });

  it("印の付かないホストの nd-factory のページは開かず、開けなかった URL は、開いたタブを閉じて誤りを返す", async () => {
    const { page, state } = await connected((given) => given.blocked.set(STAGING, "net::ERR_NAME_NOT_RESOLVED"));
    expect(await ask(page, 2, { op: "open", url: `${ND}./sessions` })).toEqual({ ok: false, error: "origin" });
    expect(state.nextTab).toBe(8);
    expect(await ask(page, 3, { op: "open", url: STAGING })).toEqual({ ok: false, error: "failed", message: "net::ERR_NAME_NOT_RESOLVED" });
    expect(state.closed).toEqual([8]);
  });

  it("操作の外のタブ・見せていないセッション・nd-factory への移動は断り、Chrome へ送らない", async () => {
    const { page, state } = await connected((given) => given.open.set(USER, OTHER));
    state.commands.length = 0;
    expect(await ask(page, 2, { op: "close", tab: 99 })).toEqual({ ok: false, error: "tab" });
    expect(await ask(page, 3, command(99, "DOM.enable"))).toEqual({ ok: false, error: "tab" });
    expect(await ask(page, 4, command(TAB, "DOM.enable", {}, "child"))).toEqual({ ok: false, error: "tab" });
    expect(await ask(page, 5, command(USER, "Page.navigate", { url: `${ND}/sessions` }))).toEqual({ ok: false, error: "origin" });
    expect(state.commands).toEqual([]);
    expect(state.closed).toEqual([]);
  });

  it("Target.setAutoAttach は Chrome へ送らずに済んだと答え、ほかの命令は送って結果を返す", async () => {
    const { page, state } = await connected();
    state.commands.length = 0;
    expect(await ask(page, 2, command(TAB, "Target.setAutoAttach", { autoAttach: true }))).toEqual({ ok: true, result: {} });
    expect(state.commands).toEqual([]);
    expect(await ask(page, 3, command(TAB, "Page.getFrameTree"))).toEqual({ ok: true, result: { frameTree: { frame: { url: "about:blank" } } } });
    expect(state.commands).toEqual([[TAB, "Page.getFrameTree"]]);
  });

  it("答えを待つ間に操作の外に出たタブの中身は渡さない", async () => {
    const { events, page } = await connected();
    const reply = ask(page, 2, command(TAB, "Page.getFrameTree"));
    events.tabRemoved.fire(TAB);
    expect(await reply).toEqual({ ok: false, error: "tab" });
  });
});

describe("判定", () => {
  const LOCKED: Locked = { origins: [ND], opened: [] };
  it.each([`${ND}/a`, "https://nd.example.com./a", `blob:${ND}/1`])("%s は nd-factory のページ", (url) => {
    expect(isLocked(url, LOCKED)).toBe(true);
    expect(canOpen(url, LOCKED)).toBe(false);
  });
  it("足した nd-factory は、AI のために開いたタブでだけ開ける。印の付かない、末尾に . の付いたホストは開けない", () => {
    const inMade: Locked = { origins: [ND], opened: [ND] };
    expect([`${ND}/a`, "https://nd.example.com./a"].map((url) => canOpen(url, inMade))).toEqual([true, false]);
  });
  it.each([STAGING, `${ND}:8443`, "https://github.com/settings", "http://192.0.2.1:3000", "about:blank", "data:text/html,x"])("%s は開ける", (url) => {
    expect(canOpen(url, LOCKED)).toBe(true);
  });
  it.each(["file:///etc/passwd", "chrome://settings", "chrome-extension://a/scope.html", "view-source:https://staging.example.com", "javascript:0", undefined])("%s は開けない", (url) => {
    expect(canOpen(url, LOCKED)).toBe(false);
  });
});
