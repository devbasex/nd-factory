import { extensionAnswer, connectionSignatureText } from "@nd-factory/contracts/browser-extension";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { addOrigin, openChrome, pressIcon } from "./support/extension.ts";
import { Front, press } from "./support/front.ts";
import { COOKIE, SECRET, serveSite, type Site } from "./support/sites.ts";

// 拡張機能の操作と守りを、本物の Chromium と本物のサーバーで確かめる（docs/nd-factory/local-browser.md の「どのテストで確かめるか」）。
// フロントの代わりは、足した偽の nd-factory のページである

/** nd: 足した nd-factory。marked: 足していない別の環境の nd-factory。staging: 許すサイト。other: 許さないサイト */
let [nd, marked, staging, second, other, github]: Site[] = [];
let context: BrowserContext;
let id: string;
let front: Front;

test.beforeEach(async () => {
  [nd, marked, staging, second, other, github] = await Promise.all([
    serveSite("localhost"),
    serveSite("marked.localhost", true),
    serveSite("staging.localhost"),
    serveSite("second.localhost"),
    serveSite("other.localhost"),
    serveSite("github.com"),
  ]);
  ({ context, id } = await openChrome([`${nd!.origin}/*`], { args: [`--host-resolver-rules=MAP *github.com 127.0.0.1:${new URL(github!.origin).port}`] }));
  const page = await visit(nd!.origin);
  await addOrigin(context, id, page);
  front = await new Front(page).listen();
  nd!.hits.length = 0;
});
test.afterEach(async () => {
  await context.close();
  for (const site of [nd, marked, staging, second, other, github]) site!.close();
});

async function visit(url: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url);
  return page;
}
const worker = () => context.serviceWorkers()[0]!;
const tabIds = (title?: string) => worker().evaluate(async (named) => (await chrome.debugger.getTargets()).filter((one) => one.tabId !== undefined && (named === undefined || one.title === named)).map((one) => one.tabId!), title);
/** 操作しているタブの印 */
const marks = () =>
  worker().evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const badges = await Promise.all(tabs.map(({ id: tabId }) => chrome.action.getBadgeText({ tabId: tabId! })));
    return { groups: (await chrome.tabGroups.query({})).map(({ title }) => title), badges: badges.filter((badge) => badge !== "").length, rules: (await chrome.declarativeNetRequest.getSessionRules()).length };
  });
const UNMARKED = { groups: [], badges: 0, rules: 0 };
const nextWindow = () => context.waitForEvent("page", (page) => page.url().endsWith("/scope.html"));
/** ページの中で、`url` を呼ぶ式。要求が出たかは、サーバーに届いた数で見る */
const settle = "new Promise((resolve) => setTimeout(resolve, 300))";
const inFrame = (url: string) => `(() => { const frame = document.body.appendChild(document.createElement("iframe")); frame.src = ${JSON.stringify(url)}; return ${settle}; })()`;
const goTo = (url: string) => `(location.href = ${JSON.stringify(url)}, 0)`;

test.describe("範囲", () => {
  test("初めての範囲は拡張機能の窓で許し、許すまで何も操作できない。同じ範囲なら、次は窓を出さない", async () => {
    const opened = nextWindow();
    await front.connect(staging!.origin);
    const window = await opened;
    await expect(window.locator("#page")).toHaveText(nd!.origin);
    await expect(window.locator("#origins li")).toHaveText([staging!.origin]);
    for (const url of ["about:blank", staging!.origin]) expect(await front.ask({ op: "open", url })).toEqual({ ok: false, error: "origin" });
    expect(await front.scope()).toBeUndefined();

    await press(window, "allow");
    await expect.poll(front.scope).toEqual({ origins: [staging!.origin], tabs: 0 });
    await front.send({ type: "nd-extension:disconnect" });
    await expect.poll(front.reason).toBe("page");

    const again = await new Front(front.page, "bcn_01935b4e-7c2a-7d10-8f3e-000000000002").listen();
    await again.connect(staging!.origin);
    await expect.poll(again.scope).toEqual({ origins: [staging!.origin], tabs: 0 });
    expect(context.pages().filter((page) => page.url().includes("scope.html"))).toEqual([]);
  });

  for (const [how, refuse] of [
    ["断る", (window: Page) => press(window, "refuse")],
    ["窓を閉じる", (window: Page) => window.close()],
  ] as const) {
    test(`${how}と、つながらない`, async () => {
      const opened = nextWindow();
      await front.connect(staging!.origin);
      const window = await opened;
      await expect(window.locator("#allow")).toBeEnabled();
      await refuse(window);
      await expect.poll(front.reason).toBe("refused");
      expect(await marks()).toEqual(UNMARKED);
    });
  }

  test("つないだ後に広げるときも窓で許す。断ると、前の範囲のまま使える", async () => {
    await front.allow(context, staging!.origin);
    const opened = nextWindow();
    await front.connect(second!.origin);
    await press(await opened, "refuse");
    await expect.poll(async () => (await front.answers()).filter(({ type }) => type === "nd-extension:scope").length).toBe(2);
    expect(await front.scope()).toEqual({ origins: [staging!.origin], tabs: 0 });
    expect(await front.ask({ op: "open", url: second!.origin })).toEqual({ ok: false, error: "origin" });

    await front.allow(context, second!.origin);
    expect(await front.ask({ op: "open", url: second!.origin })).toMatchObject({ ok: true });
  });

  test("許していないオリジンへは、どの道でも移動できず、要求も届かない", async () => {
    await front.allow(context, staging!.origin);
    expect(await front.ask({ op: "open", url: other!.origin })).toEqual({ ok: false, error: "origin" });
    for (const url of ["file:///etc/hostname", "chrome://version", "data:text/html,x", "javascript:0"]) {
      expect(await front.ask({ op: "open", url }), url).toEqual({ ok: false, error: "invalid" });
    }
    const tab = await front.open(staging!.origin);
    for (const url of [other!.origin, "file:///etc/hostname", "chrome://version", "data:text/html,x", `view-source:${staging!.origin}`]) {
      expect(await front.command(tab, "Page.navigate", { url }), url).toEqual({ ok: false, error: "origin" });
    }
    await front.run(tab, inFrame(`${other!.origin}/frame`));
    await front.run(tab, goTo(`${other!.origin}/script`));
    await expect.poll(() => front.run(tab, "location.protocol")).toBe("chrome-error:");
    expect(await front.command(tab, "Page.navigate", { url: `${staging!.origin}/redirect?to=${other!.origin}/redirected` })).toMatchObject({ ok: true, result: { errorText: "net::ERR_BLOCKED_BY_CLIENT" } });
    expect(other!.hits).toEqual([]);
  });

  test("許していないオリジンのページを、Service Worker が通信なしで返しても読めない", async () => {
    const user = await visit(other!.origin);
    await user.evaluate(async () => void (await navigator.serviceWorker.register("/sw.js"), await navigator.serviceWorker.ready));
    await user.goto(`${other!.origin}/from-worker`);
    expect(await user.title()).toBe(SECRET);

    await front.allow(context, staging!.origin, second!.origin);
    const tab = await front.open(staging!.origin);
    await front.run(tab, goTo(`${other!.origin}/script`));
    await expect.poll(() => front.run(tab, "location.protocol")).toBe("chrome-error:");

    // 別のプロセスで動く埋め込みが、自分で移動する
    await front.command(tab, "Page.navigate", { url: staging!.origin });
    await front.command(tab, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    await front.run(tab, inFrame(`${second!.origin}/frame`));
    await expect.poll(() => front.events("Target.attachedToTarget")).toHaveLength(1);
    const child = (await front.events("Target.attachedToTarget"))[0]!.params["sessionId"] as string;
    expect(await front.run(tab, "document.title", child)).toBe("second.localhost");
    await front.run(tab, goTo(`${other!.origin}/child`), child);
    await expect.poll(() => front.run(tab, "location.protocol", child)).toBe("chrome-error:");
    expect(JSON.stringify(await front.answers())).not.toContain(SECRET);
  });

  test("操作しているタブから開いた新しいタブは、許したオリジンならグループに入れ、ほかは閉じる", async () => {
    await front.allow(context, staging!.origin);
    const tab = await front.open(staging!.origin);
    await front.run(tab, `window.open("${staging!.origin}/opened", "_blank", "width=300,height=300"), 0`);
    await expect.poll(front.scope).toEqual({ origins: [staging!.origin], tabs: 2 });
    const opened = (await front.answers()).flatMap((one) => (one.type === "nd-extension:event" && one.event.event === "tab_opened" ? [one.event] : [])).at(-1)!;
    expect(opened.url).toBe(`${staging!.origin}/opened`);
    expect(await front.run(opened.tab, "location.pathname")).toBe("/opened");
    expect(await marks()).toMatchObject({ groups: ["nd-factory"], badges: 2 });

    const before = (await tabIds()).length;
    const closed = context.waitForEvent("page").then((page) => page.waitForEvent("close"));
    await front.run(tab, `window.open("${other!.origin}/opened", "_blank", "noopener"), 0`);
    await closed;
    expect(await tabIds()).toHaveLength(before);
    expect(await front.scope()).toEqual({ origins: [staging!.origin], tabs: 2 });
  });

  // 守りより先に開いたページを使わせないか。Service Worker が通信なしで返すので、速く開く
  for (const [how, move] of [
    ["移って", (url: string) => `window.open("").location.href = ${JSON.stringify(url)}`],
    ["埋め込みを足して", (url: string) => `window.open("").document.body.innerHTML = ${JSON.stringify(`<iframe src="${url}"></iframe>`)}`],
  ] as const) {
    test(`空のまま開いた新しいタブで、許していないオリジンと nd-factory へ${how}も、中身を読めない`, async () => {
      for (const site of [other!, nd!]) {
        const user = await visit(site.origin);
        await user.evaluate(async () => void (await navigator.serviceWorker.register("/sw.js"), await navigator.serviceWorker.ready));
        await user.close();
      }
      await front.allow(context, staging!.origin);
      const tab = await front.open(staging!.origin);
      const before = (await tabIds()).length;
      for (const site of [other!, nd!]) await front.run(tab, `(() => { for (let i = 0; i < 5; i++) ${move(`${site.origin}/late`)}; return ${settle}; })()`);
      // 残って操作できるタブがあれば、止めたページか、空のページだけを出している
      const listed = async () => ((await front.ask({ op: "tabs" })) as { tabs: { tab: number; url: string }[] }).tabs.filter((one) => one.tab !== tab);
      await expect.poll(async () => (await tabIds()).length - before - (await listed()).length).toBe(0);
      for (const one of await listed()) {
        expect(one.url).toMatch(/^(about:blank|chrome-error:)/);
        await front.command(one.tab, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      }
      const children = await front.events("Target.attachedToTarget");
      for (const { tab: at, params } of children) expect(await front.run(at, "document.title", params["sessionId"] as string)).not.toBe(SECRET);
      expect(JSON.stringify(await front.answers())).not.toContain(SECRET);
    });
  }

  test("利用者のタブには、命令も、閉じることも届かない", async () => {
    const user = await visit(`${staging!.origin}/user`);
    await user.evaluate(() => void (document.title = "user tab"));
    const [userTab] = await tabIds("user tab");
    await front.allow(context, staging!.origin);
    await front.open(staging!.origin);
    expect(await front.command(userTab!, "Runtime.evaluate", { expression: "1" })).toEqual({ ok: false, error: "tab" });
    expect(await front.ask({ op: "close", tab: userTab })).toEqual({ ok: false, error: "tab" });
    expect(await front.ask({ op: "tabs" })).toMatchObject({ tabs: [{ url: `${staging!.origin}/` }] });
    expect(user.isClosed()).toBe(false);
  });
});

test.describe("タブを開く窓", () => {
  const windowOf = (tab: number) => worker().evaluate(async (id) => (await chrome.tabs.get(id)).windowId, tab);
  const pageTab = () => worker().evaluate(async (url) => (await chrome.tabs.query({ url: `${url}/*` }))[0]!.id!, nd!.origin);
  /** 手前に、利用者の窓を出す。`popup` は、アプリの窓と同じくタブを足せない */
  const openInFront = async (type: "normal" | "popup") => {
    const opened = context.waitForEvent("page");
    await worker().evaluate(async (kind) => void (await chrome.windows.create({ url: "about:blank", type: kind, focused: true })), type);
    await opened;
  };
  /** つないだページのタブを、新しい窓へ移す */
  const movePage = async (type: "normal" | "popup") => {
    const tabId = await pageTab();
    return worker().evaluate(async ([id, kind]) => (await chrome.windows.create({ tabId: id, type: kind }))!.id!, [tabId, type] as const);
  };
  /** これから開くタブの窓を、閉じたものも含めて集める。範囲を許す窓は除く */
  const recordOpened = async () => {
    await worker().evaluate(() => {
      const opened: number[] = [];
      Object.assign(globalThis, { opened });
      chrome.tabs.onCreated.addListener(({ url, pendingUrl, windowId }) => !(pendingUrl || url)?.endsWith("/scope.html") && opened.push(windowId));
    });
    return () => worker().evaluate(() => (globalThis as unknown as { opened: number[] }).opened);
  };

  for (const type of ["normal", "popup"] as const) {
    test(`手前に別の窓（${type}）があっても、確かめるタブも操作するタブも、つないだページの窓に開く`, async () => {
      const home = await windowOf(await pageTab());
      await openInFront(type);
      const opened = await recordOpened();
      await front.allow(context, staging!.origin);
      const tab = await front.open(staging!.origin);
      expect(await opened()).toEqual([home, home]);
      expect(await windowOf(tab)).toBe(home);
    });
  }

  test("つないだページが別の窓へ移ると、次のタブと、そこから開いたタブは移った先の窓に開き、前のタブは動かない", async () => {
    const home = await windowOf(await pageTab());
    await front.allow(context, staging!.origin);
    const first = await front.open(staging!.origin);
    const moved = await movePage("normal");
    await openInFront("normal");
    const second = await front.open(staging!.origin);
    expect([await windowOf(first), await windowOf(second)]).toEqual([home, moved]);
    await front.run(second, `window.open("${staging!.origin}/opened", "_blank", "width=300,height=300"), 0`);
    await expect.poll(front.scope).toEqual({ origins: [staging!.origin], tabs: 3 });
    const { tabs } = (await front.ask({ op: "tabs" })) as { tabs: { tab: number }[] };
    const child = tabs.find(({ tab }) => tab !== first && tab !== second)!.tab;
    expect(await windowOf(child)).toBe(moved);
    expect(await marks()).toMatchObject({ groups: ["nd-factory", "nd-factory"], badges: 3 });
  });

  test("つないだページがタブを足せない窓にあれば、ふつうの窓に開く", async () => {
    // ページが出ていった後も、ふつうの窓を残す
    await visit(other!.origin);
    const app = await movePage("popup");
    await front.allow(context, staging!.origin);
    const at = await windowOf(await front.open(staging!.origin));
    expect(at).not.toBe(app);
    expect(await worker().evaluate(async (id) => (await chrome.windows.get(id)).type, at)).toBe("normal");
  });
});

test.describe("命令", () => {
  test("一覧に無い命令と、PC のファイルを渡す命令を断る", async () => {
    await front.allow(context, staging!.origin);
    const tab = await front.open(staging!.origin);
    for (const method of ["Fetch.enable", "Storage.getCookies", "Network.getCookies", "Network.setBypassServiceWorker", "DOM.setFileInputFiles", "Target.createTarget"]) {
      expect(await front.command(tab, method), method).toEqual({ ok: false, error: "invalid" });
    }
    const data = { items: [], files: ["/etc/hostname"], dragOperationsMask: 1 };
    expect(await front.command(tab, "Input.dispatchDragEvent", { type: "drop", x: 1, y: 1, data })).toEqual({ ok: false, error: "invalid" });
  });

  test("開く・入力・クリック・スクリーンショットができ、Chrome の誤りの文が届く", async () => {
    await front.allow(context, staging!.origin);
    const tab = await front.open(staging!.origin);
    await front.run(tab, `document.body.innerHTML = '<input style="position:fixed;inset:0">', document.querySelector("input").focus()`);
    for (const type of ["mousePressed", "mouseReleased"]) await front.command(tab, "Input.dispatchMouseEvent", { type, x: 5, y: 5, button: "left", clickCount: 1 });
    await front.command(tab, "Input.insertText", { text: "hello" });
    expect(await front.run(tab, `document.querySelector("input").value`)).toBe("hello");
    expect(await front.command(tab, "Page.captureScreenshot", { format: "jpeg" })).toMatchObject({ result: { data: expect.stringMatching(/^\/9j\//) as unknown } });
    expect(await front.command(tab, "DOM.resolveNode", { backendNodeId: 999_999 })).toEqual({ ok: false, error: "failed", message: "No node with given id found" });
    expect(await front.ask({ op: "close", tab })).toEqual({ ok: true });
    await expect.poll(front.scope).toEqual({ origins: [staging!.origin], tabs: 0 });
  });

  test("Cookie の値を、どの知らせにも載せない", async () => {
    await front.allow(context, staging!.origin);
    const tab = await front.open(`${staging!.origin}/cookie`);
    await front.command(tab, "Network.enable");
    await front.run(tab, `fetch("/redirect?to=/cookie").then(() => new Promise((resolve) => { new WebSocket(location.origin.replace("http", "ws")).onclose = resolve; }))`);
    await front.command(tab, "Page.reload");
    await expect.poll(async () => (await front.events("Network.responseReceived")).length).toBeGreaterThan(1);
    expect(await front.events("Network.webSocketCreated")).toHaveLength(1);
    expect(JSON.stringify(await front.answers())).not.toContain(COOKIE);
  });
});

test.describe("nd-factory と GitHub のページ", () => {
  /** 許したサイトのページの中から `url` を呼ぶ式 */
  const calls: Record<string, (origin: string) => string> = {
    fetch: (origin) => `fetch("${origin}/x", { mode: "no-cors" }).catch(() => 0).then(() => ${settle})`,
    画像: (origin) => `(new Image().src = "${origin}/x", ${settle})`,
    "利用者の名前の付いた WebSocket": (origin) => `(new WebSocket("${origin.replace("http://", "ws://user@")}"), ${settle})`,
    WebSocket: (origin) => `(new WebSocket("${origin.replace("http", "ws")}"), ${settle})`,
    Worker: (origin) => `(new Worker(URL.createObjectURL(new Blob(['fetch("${origin}/x", { mode: "no-cors" })']))), ${settle})`,
    "同じオリジンの SharedWorker": (origin) => `(new SharedWorker(URL.createObjectURL(new Blob(['fetch("${origin}/x", { mode: "no-cors" })']))), ${settle})`,
    "data: の SharedWorker": (origin) => `(new SharedWorker("data:text/javascript," + encodeURIComponent('fetch("${origin}/x", { mode: "no-cors" })')), ${settle})`,
  };
  for (const [name, call] of Object.entries(calls)) {
    test(`足した nd-factory へは、${name} の要求も届かない`, async () => {
      await front.allow(context, staging!.origin);
      const tab = await front.open(staging!.origin);
      // 同じ式が、守らないサイトには届く
      await front.run(tab, call(other!.origin));
      await expect.poll(() => other!.hits.length).toBeGreaterThan(0);
      await front.run(tab, call(nd!.origin));
      expect(nd!.hits).toEqual([]);
    });
  }

  test("足した nd-factory へは、移動・スクリプトからの移動・転送・埋め込み・Fetch の命令を挟んだ移動の要求が 1 つも届かない", async () => {
    await front.allow(context, staging!.origin);
    const tab = await front.open(staging!.origin);
    expect(await front.ask({ op: "open", url: `${nd!.origin}/open` })).toEqual({ ok: false, error: "origin" });
    expect(await front.command(tab, "Page.navigate", { url: `${nd!.origin}/navigate` })).toEqual({ ok: false, error: "origin" });
    await front.run(tab, inFrame(`${nd!.origin}/frame`));
    await front.command(tab, "Page.navigate", { url: `${staging!.origin}/redirect?to=${nd!.origin}/redirected` });
    await front.command(tab, "Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await front.command(tab, "Page.navigate", { url: staging!.origin });
    await front.run(tab, goTo(`${nd!.origin}/script`));
    await expect.poll(() => front.run(tab, "location.protocol")).toBe("chrome-error:");
    expect(nd!.hits).toEqual([]);
  });

  test("印のヘッダーだけで見分ける別の環境は、許しても範囲から外れ、印の付かない応答も開けない", async () => {
    await front.allow(context, staging!.origin);
    const opened = nextWindow();
    await front.connect(marked!.origin);
    await press(await opened, "allow");
    await expect.poll(async () => (await front.answers()).filter(({ type }) => type === "nd-extension:scope").length).toBe(2);
    expect(await front.scope()).toEqual({ origins: [staging!.origin], tabs: 0 });
    // 見分けるための 1 回だけが届く
    expect(marked!.hits).toEqual(["/"]);

    const tab = await front.open(staging!.origin);
    for (const path of ["/", "/assets/x.js", "/denied"]) {
      const url = `${marked!.origin}${path}`;
      expect(await front.ask({ op: "open", url }), path).toEqual({ ok: false, error: "origin" });
      expect(await front.command(tab, "Page.navigate", { url }), path).toEqual({ ok: false, error: "origin" });
      await front.command(tab, "Page.navigate", { url: `${staging!.origin}/redirect?to=${url}` });
      await front.command(tab, "Page.navigate", { url: staging!.origin });
      await front.run(tab, inFrame(url));
      await front.run(tab, `fetch("${url}", { mode: "no-cors" }).catch(() => 0)`);
      await front.run(tab, goTo(url));
      await expect.poll(() => front.run(tab, "location.protocol"), path).toBe("chrome-error:");
      await front.command(tab, "Page.navigate", { url: staging!.origin });
    }
    expect(marked!.hits).toEqual(["/"]);
    expect(JSON.stringify(await front.answers())).not.toContain(SECRET);
    // 本人のタブでは、今までどおり開く
    expect(await (await visit(marked!.origin)).title()).toBe("marked.localhost");
  });

  test("別の環境だけを許すと、つながらない。Service Worker がページを返す環境でも見分ける", async () => {
    const user = await visit(marked!.origin);
    await user.evaluate(async () => void (await navigator.serviceWorker.register("/sw.js"), await navigator.serviceWorker.ready));
    const opened = nextWindow();
    await front.connect(marked!.origin);
    await press(await opened, "allow");
    await expect.poll(front.reason).toBe("failed");
    await expect.poll(marks).toEqual(UNMARKED);
    // 確かめるために開いたタブは残らない
    await expect.poll(() => context.pages().filter((page) => page !== user && page !== front.page && page.url().startsWith("http"))).toEqual([]);
  });

  test("見分けられないサイトは開かせず、答えるようになったら開く。よそへ転送するだけのサイトは開ける", async () => {
    let broken = true;
    second!.paths["/"] = (response) => response.writeHead(broken ? 503 : 200).end("second");
    staging!.paths["/"] = (response) => response.writeHead(302, { location: `${other!.origin}/login` }).end();
    await front.allow(context, staging!.origin, second!.origin);
    const tab = await front.open(`${staging!.origin}/page`);
    expect(await front.ask({ op: "open", url: `${second!.origin}/page` })).toMatchObject({ ok: false, error: "failed", message: expect.stringContaining(second!.origin) as unknown });
    await front.run(tab, goTo(`${second!.origin}/page`));
    await expect.poll(() => front.run(tab, "location.protocol")).toBe("chrome-error:");
    expect(second!.hits).not.toContain("/page");
    broken = false;
    expect(await front.command(tab, "Page.navigate", { url: `${second!.origin}/page` })).toMatchObject({ ok: true });
    expect(await front.run(tab, "document.title")).toBe("second.localhost");
    expect(other!.hits).toEqual([]);
  });

  test("許したサイトの一部の応答にだけ印があっても、その中身は、新しいタブからも読めない", async () => {
    await front.allow(context, staging!.origin);
    const tab = await front.open(staging!.origin);
    const url = `${staging!.origin}/marked`;
    expect(await front.command(tab, "Page.navigate", { url })).toMatchObject({ result: { errorText: "net::ERR_BLOCKED_BY_CLIENT" } });
    await front.command(tab, "Page.navigate", { url: staging!.origin });
    await front.run(tab, inFrame(url));
    expect(await front.run(tab, `fetch("/marked").then((response) => response.text(), () => "stopped")`)).toBe("stopped");
    const closed = context.waitForEvent("page").then((page) => page.waitForEvent("close"));
    await front.run(tab, `window.open("${url}"), 0`);
    await closed;
    // 操作しているタブから開いた新しいタブに守りを掛ける前でも、開かない。まだ操作に入らないタブで見る
    await expect(visit(url)).rejects.toThrow("ERR_BLOCKED_BY_CLIENT");
    // 空のまま開いてから移る
    await front.run(tab, `(window.open("").location.href = "${url}", 0)`);
    await expect.poll(async () => (await front.scope())?.tabs).toBe(2);
    const listed = (await front.ask({ op: "tabs" })) as { tabs: { tab: number }[] };
    const late = listed.tabs.find((one) => one.tab !== tab)!.tab;
    await expect.poll(() => front.run(late, "location.protocol")).toBe("chrome-error:");
    expect(JSON.stringify(await front.answers())).not.toContain(SECRET);
  });

  test("nd-factory と GitHub だけを頼むと、窓も出さずに断る。ほかと一緒なら、窓に理由を出して除く", async () => {
    const locked = [nd!.origin, github!.origin, github!.origin.replace("github", "gist.github")];
    await front.connect(...locked);
    await expect.poll(front.reason).toBe("failed");
    expect(context.pages().filter((page) => page.url().includes("scope.html"))).toEqual([]);

    const opened = nextWindow();
    await front.connect(staging!.origin, ...locked);
    const window = await opened;
    await expect(window.locator("#origins li")).toHaveText([staging!.origin]);
    await expect(window.locator("#locked li")).toHaveText(locked);
    await press(window, "allow");
    await expect.poll(front.scope).toEqual({ origins: [staging!.origin], tabs: 0 });

    const tab = await front.open(staging!.origin);
    // 作り物の GitHub は TLS を話さない。止めなければ、別の誤りになる
    const stopped = async () => (await front.events("Network.loadingFailed")).filter(({ params }) => params["type"] === "Document" && params["errorText"] === "net::ERR_BLOCKED_BY_CLIENT").length;
    await front.run(tab, inFrame(`${github!.origin}/frame`));
    await expect.poll(stopped).toBe(1);
    await front.run(tab, goTo(`${github!.origin}/script`));
    await expect.poll(stopped).toBe(2);
    expect(nd!.hits).toEqual([]);
  });

  test("許したサイトに載った GitHub の画像は止めない", async () => {
    await front.allow(context, staging!.origin);
    const tab = await front.open(staging!.origin);
    await front.run(tab, `(new Image().src = "${github!.origin}/logo.png", 0)`);
    await expect.poll(() => github!.hits.length).toBeGreaterThan(0);
  });
});

test.describe("つなぐ・切る", () => {
  test("API の値へ、Chrome が知らせるオリジンで署名する", async () => {
    const challenge = "c".repeat(43);
    await front.send({ type: "nd-extension:signature-request", challenge });
    await expect.poll(front.answers).toHaveLength(1);
    const [answer] = await front.answers();
    const key = await front.page.evaluate(
      () =>
        new Promise((resolve) => {
          window.addEventListener("message", ({ data }) => data.type === "nd-extension:public-key" && resolve(data));
          window.postMessage({ type: "nd-extension:public-key-request" }, location.origin);
        }),
    );
    const raw = Buffer.from(extensionAnswer.parse(key).public_key, "base64url");
    const publicKey = await crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const signature = Buffer.from((answer as { signature: string }).signature, "base64url");
    const verify = (origin: string) => crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, signature, Buffer.from(connectionSignatureText(origin, answer!.connection_id, challenge)));
    expect([await verify(nd!.origin), await verify("https://nd.example.com")]).toEqual([true, false]);
  });

  test("後から開いた nd-factory のページは、前の接続が切れるまでつなげない", async () => {
    await front.allow(context, staging!.origin);
    const later = await new Front(await visit(nd!.origin), "bcn_01935b4e-7c2a-7d10-8f3e-000000000002").listen();
    await later.connect(staging!.origin);
    await expect.poll(later.reason).toBe("busy");
    await front.send({ type: "nd-extension:disconnect" });
    await expect.poll(front.reason).toBe("page");
    await later.connect(staging!.origin);
    await expect.poll(later.scope).toEqual({ origins: [staging!.origin], tabs: 0 });
  });

  const ways: Record<string, { act: () => Promise<unknown>; reason?: string }> = {
    "アイコンの「切断」": {
      act: async () => {
        await front.page.bringToFront();
        const popup = await pressIcon(context, id, front.page);
        await expect.poll(() => popup.run(`document.querySelector("#connection").hidden`)).toBe(false);
        expect(await popup.run(`document.querySelector("#sites").textContent`)).toBe(staging!.origin);
        await popup.run(`document.querySelector("#disconnect").click()`);
        await expect.poll(() => popup.run(`document.querySelector("#connection").hidden`)).toBe(true);
      },
      reason: "icon",
    },
    "nd-factory のページを閉じること": { act: () => front.page.close() },
    "nd-factory のページの読み込み直し": { act: () => front.page.reload() },
    "オリジンの許可を外すこと": { act: () => worker().evaluate((pattern) => chrome.permissions.remove({ origins: [pattern] }), `${nd!.origin}/*`), reason: "failed" },
  };
  for (const [name, { act, reason }] of Object.entries(ways)) {
    test(`${name}で切れ、印が消えて、タブはふだんのタブに戻る`, async () => {
      await front.allow(context, staging!.origin);
      const tab = await front.open(staging!.origin);
      const page = context.pages().find((one) => one.url().startsWith(staging!.origin))!;
      await expect.poll(marks).toMatchObject({ groups: ["nd-factory"], badges: 1 });
      // Chrome は、タブが移ると印を消す
      await front.command(tab, "Page.navigate", { url: `${staging!.origin}/next` });
      await expect.poll(marks).toMatchObject({ badges: 1 });

      await act();
      if (reason !== undefined) await expect.poll(front.reason).toBe(reason);
      await expect.poll(marks).toEqual(UNMARKED);
      await page.goto(other!.origin);
      expect(await page.title()).toBe("other.localhost");
    });
  }
});
