import { extensionAnswer, connectionSignatureText } from "@nd-factory/contracts/browser-extension";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { join } from "node:path";
import { addOrigin, openChrome, pressIcon } from "./support/extension.ts";
import { Front, press } from "./support/front.ts";
import { COOKIE, SECRET, serveSite, type Site } from "./support/sites.ts";

// 拡張機能の操作と守りを、本物の Chromium と本物のサーバーで確かめる（docs/nd-factory/local-browser.md の「どのテストで確かめるか」）。
// フロントの代わりは、足した偽の nd-factory のページである

/** nd: 足した nd-factory。marked: 足していない別の環境の nd-factory。staging: AI が開くと言ったサイト。ホストが nd の下に無いので、SharedWorker の通信も見分けられる */
let [nd, marked, staging, second, other, github]: Site[] = [];
let context: BrowserContext;
let id: string;
let front: Front;

test.beforeEach(async () => {
  [nd, marked, staging, second, other, github] = await Promise.all([
    serveSite("localhost"),
    serveSite("marked.localhost", true),
    serveSite("staging.test"),
    serveSite("second.localhost"),
    serveSite("other.localhost"),
    serveSite("github.com"),
  ]);
  ({ context, id } = await openChrome([`${nd!.origin}/*`], { args: [`--host-resolver-rules=MAP *github.com 127.0.0.1:${new URL(github!.origin).port},MAP *.test 127.0.0.1`] }));
  const page = await visit(nd!.origin);
  await addOrigin(context, id, page);
  // 初めからある空のタブも操作できるので、数を合わせるために閉じる
  await context.pages()[0]!.close();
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
    return { badges: badges.filter((badge) => badge !== "").length, rules: (await chrome.declarativeNetRequest.getSessionRules()).length };
  });
const UNMARKED = { badges: 0, rules: 0 };
const nextWindow = () => context.waitForEvent("page", (page) => page.url().endsWith("/scope.html"));
/** ページの中で、`url` を呼ぶ式。要求が出たかは、サーバーに届いた数で見る */
const settle = "new Promise((resolve) => setTimeout(resolve, 300))";
const inFrame = (url: string) => `(() => { const frame = document.body.appendChild(document.createElement("iframe")); frame.src = ${JSON.stringify(url)}; return ${settle}; })()`;
const goTo = (url: string) => `(location.href = ${JSON.stringify(url)}, 0)`;

test.describe("範囲", () => {
  test("初めは拡張機能の窓で「すべてのサイト」を許し、許すまで何も操作できない。次からは、頼むサイトが替わっても窓を出さない", async () => {
    const opened = nextWindow();
    await front.connect(staging!.origin);
    const window = await opened;
    await expect(window.locator("#page")).toHaveText(nd!.origin);
    for (const url of ["about:blank", staging!.origin]) expect(await front.ask({ op: "open", url })).toEqual({ ok: false, error: "origin" });
    expect(await front.scope()).toBeUndefined();

    await press(window, "allow");
    await expect.poll(async () => (await front.scope())?.origins).toEqual([staging!.origin]);
    await front.send({ type: "nd-extension:disconnect" });
    await expect.poll(front.reason).toBe("page");

    const again = await new Front(front.page, "bcn_01935b4e-7c2a-7d10-8f3e-000000000002").listen();
    await again.connect(second!.origin);
    await expect.poll(async () => (await again.scope())?.origins).toEqual([second!.origin]);
    expect(context.pages().filter((page) => page.url().includes("scope.html"))).toEqual([]);
  });

  test("すべてのサイトを許し済みかを、ページから問える", async () => {
    const isAllowed = () =>
      front.page.evaluate(
        () =>
          new Promise((resolve) => {
            window.addEventListener("message", ({ data }) => data.type === "nd-extension:allowed" && resolve(data));
            window.postMessage({ type: "nd-extension:allowed-request" }, location.origin);
          }),
      );
    expect(await isAllowed()).toEqual({ type: "nd-extension:allowed", all_sites: false });
    await front.allow(context);
    expect(await isAllowed()).toEqual({ type: "nd-extension:allowed", all_sites: true });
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

  test("オリジンを挙げずに頼んでも、GitHub を含むどのサイトも開け、転送も埋め込みも通る", async () => {
    await front.allow(context);
    for (const site of [other!, second!]) expect(await front.run(await front.open(site.origin), "location.origin")).toBe(site.origin);
    // 作り物の GitHub は TLS を話さないので、つなぎに行ったことを見る
    expect(await front.ask({ op: "open", url: github!.origin })).toMatchObject({ ok: false, error: "failed", message: expect.stringContaining("net::ERR_") as unknown });
    expect(github!.hits).toContain("connection");

    const tab = await front.open(`${staging!.origin}/redirect?to=${other!.origin}/redirected`);
    expect(await front.run(tab, "location.href")).toBe(`${other!.origin}/redirected`);
    await front.run(tab, inFrame(`${second!.origin}/frame`));
    expect(second!.hits).toContain("/frame");
  });

  test("ブラウザーと拡張機能のページと、PC のファイルは開けない", async () => {
    await front.allow(context);
    const tab = await front.open(staging!.origin);
    for (const url of ["file:///etc/hostname", "chrome://version", `chrome-extension://${id}/popup.html`, "javascript:0"]) {
      expect(await front.ask({ op: "open", url }), url).toEqual({ ok: false, error: "invalid" });
      expect(await front.command(tab, "Page.navigate", { url }), url).toEqual({ ok: false, error: "origin" });
    }
  });

  test("つなぐ前から開いていたタブも、つないだ後に本人が開いたタブも、操作して閉じられる", async () => {
    const before = await visit(`${other!.origin}/before`);
    await before.evaluate(() => void Object.assign(window, { kept: 1 }));
    await front.allow(context);
    expect(await front.scope()).toMatchObject({ tabs: (await front.tabs()).length });
    const find = async (path: string) => (await front.tabs()).find(({ url }) => url.endsWith(path))?.tab;
    // 読み直さずに加わる
    expect(await front.run((await find("/before"))!, "window.kept")).toBe(1);

    const after = await visit(`${second!.origin}/after`);
    await expect.poll(() => find("/after")).toBeDefined();
    expect(await front.run((await find("/after"))!, "location.pathname")).toBe("/after");
    expect(await front.ask({ op: "close", tab: (await find("/after"))! })).toEqual({ ok: true });
    await expect.poll(() => after.isClosed()).toBe(true);
    await expect.poll(() => find("/after")).toBeUndefined();
  });

  test("操作しているタブから開いた新しいタブも操作でき、フォームの送信も 1 回だけ届く", async () => {
    await front.allow(context);
    const tab = await front.open(staging!.origin);
    await front.run(tab, `(() => { document.body.innerHTML = '<form method="post" target="_blank" action="${other!.origin}/posted"></form>'; document.forms[0].submit(); })()`);
    const opened = async () => (await front.tabs()).find(({ url }) => url === `${other!.origin}/posted`);
    await expect.poll(opened).toBeDefined();
    expect(await front.run((await opened())!.tab, "document.title")).toBe("other.localhost");
    expect(other!.hits).toEqual(["/posted"]);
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
  /** これから開くタブの窓を、閉じたものも含めて集める。許す窓は除く */
  const recordOpened = async () => {
    await worker().evaluate(() => {
      const opened: number[] = [];
      Object.assign(globalThis, { opened });
      chrome.tabs.onCreated.addListener(({ url, pendingUrl, windowId }) => !(pendingUrl || url)?.endsWith("/scope.html") && opened.push(windowId));
    });
    return () => worker().evaluate(() => (globalThis as unknown as { opened: number[] }).opened);
  };

  for (const type of ["normal", "popup"] as const) {
    test(`手前に別の窓（${type}）があっても、つないだページの窓に開く`, async () => {
      const home = await windowOf(await pageTab());
      await openInFront(type);
      const opened = await recordOpened();
      await front.allow(context, staging!.origin);
      const tab = await front.open(staging!.origin);
      expect(await opened()).toEqual([home]);
      expect(await windowOf(tab)).toBe(home);
    });
  }

  test("つないだページが別の窓へ移ると、次のタブは移った先の窓に開き、前のタブは動かない", async () => {
    const home = await windowOf(await pageTab());
    await front.allow(context, staging!.origin);
    const first = await front.open(staging!.origin);
    const moved = await movePage("normal");
    await openInFront("normal");
    const second = await front.open(staging!.origin);
    expect([await windowOf(first), await windowOf(second)]).toEqual([home, moved]);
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

  /** タブが窓の中で前に出ているかと、その窓が前に出ているか */
  const placeOf = (tab: number) =>
    worker().evaluate(async (id) => {
      const { active, windowId } = await chrome.tabs.get(id);
      return { active, focused: (await chrome.windows.get(windowId)).focused };
    }, tab);

  test("裏のタブへ Page.bringToFront を送ると、そのタブが前面に出る", async () => {
    await front.allow(context, staging!.origin);
    const tab = await front.open(staging!.origin);
    expect(await placeOf(tab)).toMatchObject({ active: false });
    await front.result(tab, "Page.bringToFront");
    await expect.poll(() => placeOf(tab)).toEqual({ active: true, focused: true });
  });

  test("別の窓の裏にあるタブへ Page.bringToFront を送ると、その窓も前に出る", async () => {
    await front.allow(context, staging!.origin);
    const tab = await front.open(staging!.origin);
    await openInFront("normal");
    await expect.poll(() => placeOf(tab)).toEqual({ active: false, focused: false });
    await front.result(tab, "Page.bringToFront");
    await expect.poll(() => placeOf(tab)).toEqual({ active: true, focused: true });
  });
});

test.describe("命令", () => {
  test("chrome.debugger が受ける命令は、履歴・ファイルの選択・通信の横取りも通す。受けない命令は、Chrome の誤りを返す", async () => {
    await front.allow(context);
    const tab = await front.open(`${staging!.origin}/file`);
    const { root } = await front.result<{ root: { nodeId: number } }>(tab, "DOM.getDocument");
    const input = await front.result<{ nodeId: number }>(tab, "DOM.querySelector", { nodeId: root.nodeId, selector: "input" });
    expect(await front.command(tab, "DOM.setFileInputFiles", { nodeId: input.nodeId, files: [join(import.meta.dirname, "guard.spec.ts")] })).toEqual({ ok: true, result: {} });
    expect(await front.run(tab, `document.querySelector("input").files[0]?.name`)).toBe("guard.spec.ts");
    expect(await front.command(tab, "Page.getNavigationHistory")).toMatchObject({ result: { entries: [{ url: "about:blank" }, { url: `${staging!.origin}/file` }] } });

    await front.command(tab, "Fetch.enable");
    const fetched = front.run(tab, `fetch("/real").then((response) => response.text())`);
    await expect.poll(async () => (await front.events("Fetch.requestPaused")).length).toBe(1);
    const { requestId } = (await front.events("Fetch.requestPaused"))[0]!.params;
    await front.command(tab, "Fetch.fulfillRequest", { requestId, responseCode: 200, body: Buffer.from("made up").toString("base64") });
    expect(await fetched).toBe("made up");
    expect(staging!.hits).not.toContain("/real");

    for (const method of ["Browser.getVersion", "Target.getTargets"]) expect(await front.command(tab, method), method).toMatchObject({ ok: false, error: "failed" });
  });

  test("ほかのサイトの Cookie も、タブへの命令で読み書きできる", async () => {
    await visit(`${other!.origin}/cookie`);
    await front.allow(context);
    const tab = await front.open(staging!.origin);
    await front.command(tab, "Storage.setCookies", { cookies: [{ name: "written", value: "1", url: second!.origin }] });
    for (const [method, params] of [["Storage.getCookies", {}], ["Network.getCookies", { urls: [other!.origin, second!.origin] }]] as const) {
      const { cookies } = await front.result<{ cookies: { name: string; value: string }[] }>(tab, method, params);
      expect(cookies.map(({ name, value }) => [name, value]).sort(), method).toEqual([["sid", COOKIE], ["written", "1"]]);
    }
  });

  test("PC のファイルを、ドラッグしてページに渡せる", async () => {
    await front.allow(context);
    const tab = await front.open(`${staging!.origin}/file`);
    const data = { items: [], files: [join(import.meta.dirname, "guard.spec.ts")], dragOperationsMask: 1 };
    for (const type of ["dragEnter", "dragOver", "drop"]) expect(await front.command(tab, "Input.dispatchDragEvent", { type, x: 50, y: 50, data })).toMatchObject({ ok: true });
    await expect.poll(() => front.run(tab, `document.querySelector("input").files[0]?.name`)).toBe("guard.spec.ts");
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
    await expect.poll(async () => (await front.tabs()).some((one) => one.tab === tab)).toBe(false);
  });

  test("Cookie の載る知らせも、頼んだタブの分だけ渡す", async () => {
    await front.allow(context, staging!.origin);
    const unasked = await front.open(`${staging!.origin}/cookie`);
    await front.command(unasked, "Page.reload");
    const tab = await front.open(`${staging!.origin}/cookie`);
    await front.command(tab, "Network.enable");
    await front.run(tab, `fetch("/redirect?to=/cookie").then(() => new Promise((resolve) => { new WebSocket(location.origin.replace("http", "ws")).onclose = resolve; }))`);
    await front.command(tab, "Page.reload");
    for (const method of ["Network.requestWillBeSentExtraInfo", "Network.responseReceivedExtraInfo", "Network.webSocketWillSendHandshakeRequest"]) {
      await expect.poll(async () => JSON.stringify(await front.events(method)), method).toContain(COOKIE);
    }
    await front.run(unasked, `fetch("/cookie").then(() => ${settle})`);
    const events = (await front.answers()).flatMap((one) => (one.type === "nd-extension:event" && one.event.event === "cdp" ? [one.event] : []));
    expect(events.filter((event) => event.tab === unasked)).toEqual([]);
  });
});

test.describe("nd-factory のページ", () => {
  /** サイトのページの中から `url` を呼ぶ式 */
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
    test(`本人のタブから足した nd-factory へは、${name} の要求も届かない`, async () => {
      await visit(staging!.origin);
      await front.allow(context, staging!.origin);
      const { tab } = (await front.tabs())[0]!;
      // 同じ式が、守らないサイトには届く
      await front.run(tab, call(other!.origin));
      await expect.poll(() => other!.hits.length).toBeGreaterThan(0);
      await front.run(tab, call(nd!.origin));
      expect(nd!.hits).toEqual([]);
    });
  }

  test("足した nd-factory は、AI のタブで開いて操作でき、読み直しも、移動も、ほかのサイトからの転送も、埋め込みも通る", async () => {
    await front.allow(context, nd!.origin);
    const tab = await front.open(`${nd!.origin}/open`);
    await front.run(tab, `document.body.innerHTML = '<button onclick="this.textContent = 1">press</button>'`);
    await front.run(tab, `document.querySelector("button").click()`);
    expect(await front.run(tab, "document.body.textContent")).toBe("1");
    expect(await front.command(tab, "Page.reload")).toMatchObject({ ok: true });
    for (const [act, path] of [
      [() => front.command(tab, "Page.navigate", { url: `${nd!.origin}/navigated` }), "/navigated"],
      [() => front.run(tab, goTo(`${nd!.origin}/script`)), "/script"],
      [() => front.command(tab, "Page.navigate", { url: `${staging!.origin}/redirect?to=${nd!.origin}/redirected` }), "/redirected"],
    ] as const) {
      await act();
      await expect.poll(() => front.run(tab, "location.href")).toBe(`${nd!.origin}${path}`);
    }
    await front.command(tab, "Page.navigate", { url: staging!.origin });
    await front.run(tab, inFrame(`${nd!.origin}/frame`));
    expect(nd!.hits).toContain("/frame");
    expect((await front.tabs()).map((one) => one.tab)).toEqual([tab]);
  });

  test("本人のタブからは、AI が足した nd-factory へ移動も埋め込みもできない。印の付かない命令は、AI のタブからも断る", async () => {
    await visit(staging!.origin);
    await front.allow(context);
    const user = (await front.tabs())[0]!.tab;
    const made = await front.open(staging!.origin);
    expect(await front.command(user, "Page.navigate", { url: `${nd!.origin}/navigate` })).toEqual({ ok: false, error: "origin" });
    // 末尾に `.` の付いたホストには、印が付かない
    const dotted = nd!.origin.replace("localhost", "localhost.");
    expect(await front.ask({ op: "open", url: dotted })).toEqual({ ok: false, error: "origin" });
    expect(await front.command(made, "Page.navigate", { url: dotted })).toEqual({ ok: false, error: "origin" });
    await front.run(made, inFrame(`${dotted}/frame`));
    await front.run(user, inFrame(`${nd!.origin}/frame`));
    for (const tab of [user, made]) {
      await front.command(tab, "Fetch.enable");
      await front.run(tab, `(fetch("/paused"), 0)`);
      const paused = async () => (await front.events("Fetch.requestPaused")).filter((event) => event.tab === tab);
      await expect.poll(async () => (await paused()).length).toBe(1);
      const { requestId } = (await paused())[0]!.params;
      const { frameTree } = await front.result<{ frameTree: { frame: { id: string } } }>(tab, "Page.getFrameTree");
      const commands = {
        "Fetch.continueRequest": { requestId, url: `${nd!.origin}/rewritten` },
        "Network.loadNetworkResource": { frameId: frameTree.frame.id, url: `${nd!.origin}/loaded`, options: { disableCache: true, includeCredentials: true } },
        "Target.createTarget": { url: `${nd!.origin}/created` },
      };
      for (const [method, params] of Object.entries(commands)) expect(await front.command(tab, method, params), method).toEqual({ ok: false, error: "origin" });
      await front.command(tab, "Fetch.continueRequest", { requestId });
    }
    await expect.poll(() => staging!.hits.filter((path) => path === "/paused")).toHaveLength(2);
    expect(nd!.hits).toEqual([]);
  });

  test("守りを外す命令を送っても、AI のタブは nd-factory の Service Worker を使わない。本人のタブで履歴から戻ると、操作の外に出る", async () => {
    const user = await visit(nd!.origin);
    await user.evaluate(async () => void (await navigator.serviceWorker.register("/sw.js"), await navigator.serviceWorker.ready));
    await user.goto(other!.origin);
    await front.allow(context);
    const { tab } = (await front.tabs())[0]!;
    const made = await front.open(staging!.origin);
    for (const [method, params] of [["Network.disable", {}], ["Network.setBypassServiceWorker", { bypass: false }], ["Page.disable", {}]] as const) {
      for (const one of [tab, made]) expect(await front.command(one, method, params), method).toEqual({ ok: true, result: {} });
    }
    await front.run(made, goTo(`${nd!.origin}/script`));
    // Service Worker が返せば、題は SECRET になる
    await expect.poll(() => front.run(made, "document.title")).toBe("localhost");

    const { entries } = await front.result<{ entries: { id: number; url: string }[] }>(tab, "Page.getNavigationHistory");
    await front.command(tab, "Page.navigateToHistoryEntry", { entryId: entries.find(({ url }) => url.startsWith(nd!.origin))!.id });
    await expect.poll(() => front.command(tab, "Runtime.evaluate", { expression: "document.title" })).toEqual({ ok: false, error: "tab" });
    expect(JSON.stringify(await front.answers())).not.toContain(SECRET);
  });

  test("もう開いている nd-factory のタブは、別の環境のものも、そこから空のまま開いたタブも、操作の外に置く。ほかのサイトへ移ると加わる", async () => {
    const users = [await visit(`${nd!.origin}/open`), await visit(`${marked!.origin}/open`)];
    await users[0]!.evaluate(() => void window.open(""));
    await front.allow(context);
    expect(await front.tabs()).toEqual([]);
    expect(JSON.stringify(await front.answers())).not.toContain(SECRET);
    for (const tab of [...(await tabIds("localhost")), ...(await tabIds("marked.localhost"))]) expect(await front.command(tab, "Runtime.evaluate", { expression: "1" })).toEqual({ ok: false, error: "tab" });
    // 見分けた環境は、印の付かない応答も開けない
    expect(await front.ask({ op: "open", url: `${marked!.origin}/assets/x.js` })).toEqual({ ok: false, error: "origin" });

    await users[1]!.goto(`${other!.origin}/moved`);
    await expect.poll(async () => (await front.tabs()).map(({ url }) => url)).toEqual([`${other!.origin}/moved`]);
  });

  test("本人は、つないでいる間も、操作しているタブで nd-factory を開ける。開くと、操作の外に出る", async () => {
    const user = await visit(other!.origin);
    await front.allow(context);
    for (const site of [nd!, marked!]) {
      await expect.poll(async () => (await front.tabs()).length).toBe(1);
      const { tab } = (await front.tabs())[0]!;
      await user.evaluate((url) => void (location.href = url), `${site.origin}/link`);
      await expect(user).toHaveURL(`${site.origin}/link`);
      await expect.poll(() => user.title()).toBe(new URL(site.origin).hostname);
      expect(await front.command(tab, "Runtime.evaluate", { expression: "1" })).toEqual({ ok: false, error: "tab" });
      await user.goto(other!.origin);
    }
    expect(JSON.stringify(await front.answers())).not.toContain(SECRET);
  });

  test("足していない別の環境は、AI のタブでは印で止まり、一度止まると印の付かない応答も開けない", async () => {
    await front.allow(context);
    // 足した nd-factory のページから移っても、通さない
    const tab = await front.open(nd!.origin);
    expect(await front.command(tab, "Page.navigate", { url: marked!.origin })).toMatchObject({ result: { errorText: "net::ERR_BLOCKED_BY_CLIENT" } });
    // 規則が入る前に開くと、印の付かない応答は開けてしまう
    await expect.poll(() => worker().evaluate(async () => JSON.stringify(await chrome.declarativeNetRequest.getSessionRules()))).toContain("//([^/]*@)?marked");
    expect(await front.command(tab, "Page.navigate", { url: `${marked!.origin}/denied` })).toEqual({ ok: false, error: "origin" });
    await front.command(tab, "Page.navigate", { url: staging!.origin });
    await front.run(tab, inFrame(`${marked!.origin}/assets/x.js`));
    expect(marked!.hits).toEqual(["/"]);
    expect(JSON.stringify(await front.answers())).not.toContain(SECRET);
  });

  // 守りより先に開いたページを使わせないか。Service Worker が通信なしで返すので、速く開く
  for (const [how, move] of [
    ["移って", (url: string) => `window.open("").location.href = ${JSON.stringify(url)}`],
    ["埋め込みを足して", (url: string) => `window.open("").document.body.innerHTML = ${JSON.stringify(`<iframe src="${url}"></iframe>`)}`],
  ] as const) {
    test(`本人のタブから空のまま開いた新しいタブで nd-factory へ${how}も、中身を読めない`, async () => {
      const user = await visit(nd!.origin);
      await user.evaluate(async () => void (await navigator.serviceWorker.register("/sw.js"), await navigator.serviceWorker.ready));
      await user.goto(staging!.origin);
      await front.allow(context);
      const { tab } = (await front.tabs())[0]!;
      await front.run(tab, `(() => { for (let i = 0; i < 5; i++) ${move(`${nd!.origin}/late`)}; return ${settle}; })()`);
      for (const one of (await front.tabs()).filter((each) => each.tab !== tab)) {
        expect(one.url).toMatch(/^(about:blank|chrome-error:)/);
        await front.command(one.tab, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      }
      const children = await front.events("Target.attachedToTarget");
      for (const { tab: at, params } of children) expect(await front.run(at, "document.title", params["sessionId"] as string)).not.toBe(SECRET);
      expect(JSON.stringify(await front.answers())).not.toContain(SECRET);
    });
  }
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
    const page = await context.newPage();
    // 空のタブも操作に加わるので、開くのは一度止まり、操作の外に出てから開き直される
    await page.goto(nd!.origin).catch(() => undefined);
    await expect(page).toHaveTitle("localhost");
    const later = await new Front(page, "bcn_01935b4e-7c2a-7d10-8f3e-000000000002").listen();
    await later.connect(staging!.origin);
    await expect.poll(later.reason).toBe("busy");
    await front.send({ type: "nd-extension:disconnect" });
    await expect.poll(front.reason).toBe("page");
    await later.connect(staging!.origin);
    await expect.poll(async () => (await later.scope())?.origins).toEqual([staging!.origin]);
  });

  const ways: Record<string, { act: () => Promise<unknown>; reason?: string }> = {
    "アイコンの「切断」": {
      act: async () => {
        await front.page.bringToFront();
        const popup = await pressIcon(context, id, front.page);
        await expect.poll(() => popup.run(`document.querySelector("#connection").hidden`)).toBe(false);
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
      await expect.poll(marks).toMatchObject({ badges: 1 });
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
