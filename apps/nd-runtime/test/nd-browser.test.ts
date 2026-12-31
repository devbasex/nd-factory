import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { BrowserReply, RelayedBrowserRequest } from "@nd-factory/contracts/browser-extension";
import { browserConnectionsCreateRequest, type SessionInstruction, sessionInstructionsRequest } from "@nd-factory/contracts/machine-endpoint";
import { BROWSER_RESUME_MS } from "@nd-factory/core/browser-relay";
import { EDITOR_TICKET_HEADER, RELAY_LIMITS } from "@nd-factory/core/editor-relay";
import { chromium, type Browser } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { BrowserState } from "../src/browser-port.ts";
import { type CommandRunner, createCommandRunner } from "../src/command.ts";
import type { Io } from "../src/io.ts";
import { sessionNames } from "../src/session-containers.ts";
import { type BrowserConnectionOutcome, ndBrowserCommand } from "../src/nd-browser.ts";
import { type BrowserWorld, connectionId, createBrowserWorld, type Peer, SESSION, TICKET } from "./fixtures/browser-peer.ts";
import { createHarness, type Harness, readRunState } from "./fixtures/run-harness.ts";
import { LINK_SIDES } from "./fixtures/session-links.ts";
import { MACHINE_ID } from "./support.ts";

// 手元の Chrome へつなぐ `nd-browser` と CDP の口（docs/nd-factory/detail/nd-browser.md）。
// Playwright の connectOverCDP から、口・nd ランタイム・偽の中継を通って、偽の相手（フロントと拡張機能の代わり）まで届くことを見る。
// 偽の相手は、Playwright が読む分だけの CDP の答えを返す

const ORIGIN = "https://staging.example.com";
const PAGE = `${ORIGIN}/orders?note=page-secret-url`;
const SHOT = Buffer.from("page-secret-image");

/** タブを 1 つずつ開き、Playwright が開く・クリック・スクリーンショットで読む分だけに答える拡張機能の代わり */
function fakeExtension(): Peer {
  let tabs = 0;
  const open = new Map<number, { url: string; contexts: number }>();
  return (request, emit): BrowserReply => {
    if (request.op === "tabs") return { ok: true, tabs: [...open].map(([tab, { url }]) => ({ tab, url, title: "" })) };
    if (request.op === "open") {
      tabs += 1;
      open.set(tabs, { url: request.url, contexts: 0 });
      return { ok: true, tab: tabs };
    }
    const page = open.get(request.tab);
    if (page === undefined) return { ok: false, error: "tab" };
    if (request.op === "close") {
      open.delete(request.tab);
      return { ok: true };
    }
    const frameId = `frame-${request.tab}`;
    const cdp = (method: string, params: Record<string, unknown>): void => emit({ event: "cdp", tab: request.tab, session: null, method, params });
    const world = (name: string, isDefault: boolean): void => {
      page.contexts += 1;
      cdp("Runtime.executionContextCreated", { context: { id: page.contexts, uniqueId: `context-${page.contexts}`, name, origin: "", auxData: { frameId, isDefault, type: isDefault ? "default" : "isolated" } } });
    };
    const answers: Readonly<Record<string, () => Record<string, unknown>>> = {
      "Page.getFrameTree": () => ({ frameTree: { frame: { id: frameId, loaderId: "loader-0", url: page.url, securityOrigin: "", mimeType: "text/html" } } }),
      "Runtime.enable": () => (world("", true), {}),
      "Page.createIsolatedWorld": () => (world(String(request.params["worldName"]), false), { executionContextId: page.contexts }),
      "Page.navigate": () => {
        page.url = String(request.params["url"]);
        cdp("Page.frameNavigated", { frame: { id: frameId, loaderId: "loader-1", url: page.url, securityOrigin: ORIGIN, mimeType: "text/html" }, type: "Navigation" });
        for (const name of ["init", "DOMContentLoaded", "load"]) cdp("Page.lifecycleEvent", { frameId, loaderId: "loader-1", name, timestamp: 1 });
        return { frameId, loaderId: "loader-1" };
      },
      "Runtime.evaluate": () => ({ result: { type: "object", objectId: "object-1" } }),
      "Runtime.callFunctionOn": () => ({ result: { type: "string", value: JSON.stringify({ o: [{ k: "width", v: 800 }, { k: "height", v: 600 }], id: 1 }) } }),
      "Page.getLayoutMetrics": () => {
        const viewport = { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600, scale: 1 };
        return { layoutViewport: viewport, visualViewport: viewport, cssLayoutViewport: viewport, cssVisualViewport: viewport };
      },
      "Page.captureScreenshot": () => ({ data: SHOT.toString("base64") }),
    };
    return { ok: true, result: answers[request.method]?.() ?? {} };
  };
}

const commandsOf = (requests: readonly RelayedBrowserRequest[]): string[] => requests.flatMap((request) => (request.op === "command" ? [request.method] : []));

/** 口へ WebSocket でつなぎ、開けたら 101、断られたらその状態を返す */
async function upgrade(url: string): Promise<{ status: number; socket: WebSocket }> {
  const socket = new WebSocket(url);
  socket.on("error", () => undefined);
  const status = await new Promise<number>((resolve) => {
    socket.on("open", () => resolve(101));
    socket.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
  });
  return { status, socket };
}

describe("コンテナの中の CDP の口", () => {
  let world: BrowserWorld;
  const browsers: Browser[] = [];
  const connectOverCDP = async (url: string): Promise<Browser> => {
    const browser = await chromium.connectOverCDP(url, { timeout: 10_000 });
    browsers.push(browser);
    return browser;
  };
  beforeEach(async () => {
    world = await createBrowserWorld(fakeExtension());
  });
  afterEach(async () => {
    for (const browser of browsers.splice(0)) await browser.close();
    await world.close();
  });

  it("Playwright の connectOverCDP で、開く・クリック・スクリーンショットが往復する", async () => {
    const { url } = await world.connect(connectionId(1));
    // つないだだけでは、操作に数えない（自動の更新を待たせない）
    expect(world.links.busy()).toBe(false);
    const page = await (await connectOverCDP(url)).contexts()[0]!.newPage();
    expect(world.links.busy()).toBe(true);
    await page.goto(PAGE);
    expect(page.url()).toBe(PAGE);
    await page.mouse.click(30, 40);
    expect(await page.screenshot({ type: "jpeg" })).toEqual(SHOT);

    expect(world.requests).toContainEqual({ op: "open", url: "about:blank" });
    expect(world.requests).toContainEqual(expect.objectContaining({ method: "Page.navigate", params: expect.objectContaining({ url: PAGE }) }));
    const clicks = world.requests.flatMap((request) => (request.op === "command" && request.method === "Input.dispatchMouseEvent" ? [request.params] : []));
    expect(clicks).toContainEqual(expect.objectContaining({ type: "mousePressed", x: 30, y: 40 }));
    expect(clicks).toContainEqual(expect.objectContaining({ type: "mouseReleased", x: 30, y: 40 }));
    await page.close();
    expect(world.requests.at(-1)).toEqual({ op: "close", tab: 1 });
  });

  it("つなぎ直した Playwright も、開いてあるタブを使える", async () => {
    const { url } = await world.connect(connectionId(1));
    const first = await connectOverCDP(url);
    await (await first.contexts()[0]!.newPage()).goto(PAGE);
    await first.close();
    // 前のクライアントが有効にしたものを切っておく（切らないと、次のクライアントに実行の場所の知らせが来ない）
    await vi.waitFor(() => expect(commandsOf(world.requests).slice(-2)).toEqual(["Target.setAutoAttach", "Runtime.disable"]));
    const again = await connectOverCDP(url);
    expect(again.contexts()[0]!.pages().map((page) => page.url())).toEqual([PAGE]);
  });

  it("127.0.0.1 だけで待ち、合言葉が合わなければ 404 を返す。合言葉は接続ごとに替わる", async () => {
    const { url } = await world.connect(connectionId(1));
    const { port, pathname } = new URL(url);
    expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}$/);
    // ほかの宛先でも待っていれば、127.0.0.2 にもつながる
    await expect(fetch(`http://127.0.0.2:${port}${pathname}`)).rejects.toThrow();

    const base = `127.0.0.1:${port}`;
    const wrong = `/${"A".repeat(43)}`;
    for (const path of ["/", "/json/version", wrong, `${pathname}/`, pathname.slice(0, -1)]) {
      expect((await fetch(`http://${base}${path}`)).status).toBe(404);
      expect((await fetch(`http://${base}${path}`, { method: "DELETE" })).status).toBe(404);
      expect((await upgrade(`ws://${base}${path}`)).status).toBe(404);
    }
    const { status, socket } = await upgrade(url);
    expect(status).toBe(101);
    socket.terminate();
    expect(world.links.size()).toBe(1);

    const next = await world.connect(connectionId(2));
    expect(new URL(next.url).pathname).not.toBe(pathname);
  });

  it("同時に受けるクライアントは 1 つ", async () => {
    const { url } = await world.connect(connectionId(1));
    const first = await upgrade(url);
    expect([first.status, (await upgrade(url)).status]).toEqual([101, 409]);
    first.socket.terminate();
  });

  it("開けないページと、口にも Chrome にも無いブラウザー全体への命令は、理由を返す", async () => {
    await world.close();
    world = await createBrowserWorld((request, emit) => (request.op === "command" && request.method === "Page.navigate" ? { ok: false, error: "origin" } : fake(request, emit)));
    const fake = fakeExtension();
    const { url } = await world.connect(connectionId(1));
    const browser = await connectOverCDP(url);
    const page = await browser.contexts()[0]!.newPage();
    await expect(page.goto(PAGE)).rejects.toThrow("操作できないページ");
    await expect(browser.newContext()).rejects.toThrow("既定のコンテキスト");
  });

  it("ブラウザー全体への Cookie の命令は、開いているタブへの命令に替える。タブが無ければ、開くよう返す", async () => {
    await world.close();
    const cookie = { name: "sid", value: "1", domain: "staging.example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" };
    const fake = fakeExtension();
    world = await createBrowserWorld((request, emit) => (request.op === "command" && request.method === "Storage.getCookies" ? { ok: true, result: { cookies: [cookie] } } : fake(request, emit)));
    const { url } = await world.connect(connectionId(1));
    const context = (await connectOverCDP(url)).contexts()[0]!;
    await expect(context.cookies()).rejects.toThrow("先にタブを 1 つ開いて");
    await context.newPage();
    expect(await context.cookies()).toMatchObject([{ name: "sid", value: "1" }]);
    await context.addCookies([{ name: "added", value: "2", url: ORIGIN }]);
    const sent = world.requests.filter((request) => request.op === "command" && request.method.startsWith("Storage."));
    expect(sent).toMatchObject([{ tab: 1, session: null, method: "Storage.getCookies" }, { tab: 1, session: null, method: "Storage.setCookies" }]);
    // Chrome は、タブへの命令にこの項目があると断る
    expect(JSON.stringify(sent)).not.toContain("browserContextId");
  });

  it("クライアントが切れると、有効にした領域を切り、横取りした通信を残さない", async () => {
    const { url } = await world.connect(connectionId(1));
    const browser = await connectOverCDP(url);
    const page = await browser.contexts()[0]!.newPage();
    await page.route("**/*", (route) => route.abort());
    expect(commandsOf(world.requests)).toContain("Fetch.enable");
    await browser.close();
    await vi.waitFor(() => expect(commandsOf(world.requests)).toEqual(expect.arrayContaining(["Fetch.disable", "Network.disable"])));
  });

  it("チケット・命令・URL・合言葉・ページの中身を、ログにも中継にも平文で出さない", async () => {
    const { url } = await world.connect(connectionId(1));
    const page = await (await connectOverCDP(url)).contexts()[0]!.newPage();
    await page.goto(PAGE);
    await page.screenshot();
    world.cut();
    await vi.waitFor(() => expect(world.links.size()).toBe(0));
    expect(world.links.busy()).toBe(false);

    expect(world.logs.map((line) => (JSON.parse(line) as { kind: string }).kind)).toEqual(["browser_linked", "browser_unlinked"]);
    const written = [...world.logs, ...world.frames].join("\n");
    for (const secret of [TICKET, "page-secret", SHOT.toString("base64"), "staging.example.com", "Page.navigate", new URL(url).pathname.slice(1), connectionId(1), SESSION]) expect(written).not.toContain(secret);
    // チケットは中継への接続のヘッダーだけに載せる。合言葉の控えは、所有者だけが読める
    expect(world.upgrades.map(({ headers, url: path }) => [headers[EDITOR_TICKET_HEADER], path])).toEqual([[TICKET, "/acme-test-ws"]]);
  });

  it("操作が無くても、中継への通が 10 分以上空かず、相手も返す。操作の頼みは増えない", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { url } = await world.connect(connectionId(1));
      const asked = world.requests.length;
      expect(RELAY_LIMITS.keepAliveMs * 2).toBeLessThan(10 * 60_000);
      for (let round = 0; round < 3; round += 1) {
        const sent = world.frames.length;
        vi.advanceTimersByTime(9 * 60_000);
        await vi.waitFor(() => expect(world.frames.slice(sent)).toContainEqual(expect.stringMatching(/^d/)));
      }
      expect(world.requests).toHaveLength(asked);
      // 頼み直さずに、次の操作が通る
      await (await connectOverCDP(url)).contexts()[0]!.newPage();
      expect(world.requests).toContainEqual({ op: "open", url: "about:blank" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("接続の控えは所有者だけが読め、中継が切れたら消す", async () => {
    await world.connect(connectionId(1));
    expect((await stat(world.statePath)).mode & 0o777).toBe(0o600);
    world.cut();
    await vi.waitFor(async () => expect(await world.state()).toBeNull());
  });

  it("同じセッションでつなぎ直すと、前の接続を切り、新しい接続の控えを残す", async () => {
    const before = await world.connect(connectionId(1));
    const after = await world.connect(connectionId(2));
    await vi.waitFor(async () => await expect(fetch(before.url.replace("ws:", "http:"))).rejects.toThrow());
    expect(await world.state()).toEqual(after);
    expect(world.links.size()).toBe(1);
    expect(world.execs.map((args) => args.slice(-2))).toEqual([["browser-port", connectionId(1)], ["browser-port", connectionId(2)]]);
  });
});

describe.each(LINK_SIDES)("中継が途切れたとき（口とやり取りするのが%s）", (side) => {
  let world: BrowserWorld;
  let browser: Browser | undefined;
  /** 答えを止めている頼み。放すと、拡張機能が答えたことになる */
  let held: { readonly method: string; readonly release: () => void } | null = null;
  let holds: string | null = null;
  let emit: Parameters<Peer>[1] = () => undefined;
  beforeEach(async () => {
    const fake = fakeExtension();
    world = await createBrowserWorld(
      async (request, send) => {
        emit = send;
        if (request.op === "command" && request.method === holds) {
          const { method } = request;
          holds = null;
          await new Promise<void>((release) => (held = { method, release }));
        }
        return await fake(request, send);
      },
      { resumable: true, side },
    );
  });
  afterEach(async () => {
    held = holds = null;
    await browser?.close();
    browser = undefined;
    await world.close();
  });
  const openPage = async () => {
    const { url } = await world.connect(connectionId(1));
    browser = await chromium.connectOverCDP(url, { timeout: 10_000 });
    const page = await browser.contexts()[0]!.newPage();
    await page.goto(PAGE);
    return { url, page };
  };
  const unlinked = (times = 1) => vi.waitFor(() => expect(world.logs.filter((line) => line.includes("browser_unlinked"))).toHaveLength(times));
  const pressed = () => world.requests.filter((request) => request.op === "command" && request.method === "Input.dispatchMouseEvent" && request.params["type"] === "mousePressed").length;

  it("つなぎ直すと、Playwright の接続が同じ URL のまま続き、途切れている間の命令は待ってから 1 回だけ届く", async () => {
    const { url, page } = await openPage();
    for (let round = 1; round <= 2; round += 1) {
      world.cut();
      await unlinked(round);
      const clicking = page.mouse.click(30, 40);
      world.reconnect(connectionId(1));
      await clicking;
      expect(pressed()).toBe(round);
    }
    expect(await page.screenshot({ type: "jpeg" })).toEqual(SHOT);
    expect((await world.state())?.url).toBe(url);
    expect(world.execs).toHaveLength(1);
    expect(world.links.size()).toBe(1);
  });

  it("実行中に途切れた命令は、もう一度実行せず、途切れている間に出た答えを返す", async () => {
    const { page } = await openPage();
    holds = "Input.dispatchMouseEvent";
    const moving = page.mouse.move(30, 40);
    await vi.waitFor(() => expect(held).not.toBeNull());
    const sent = world.requests.length;
    world.cut();
    await unlinked();
    held!.release();
    world.reconnect(connectionId(1));
    await moving;
    expect(world.requests).toHaveLength(sent);
  });

  it("途切れている間の知らせも、つなぎ直した後に届く", async () => {
    const { page } = await openPage();
    world.cut();
    await unlinked();
    const next = `${ORIGIN}/next`;
    emit({ event: "cdp", tab: 1, session: null, method: "Page.navigatedWithinDocument", params: { frameId: "frame-1", url: next } });
    world.reconnect(connectionId(1));
    await vi.waitFor(() => expect(page.url()).toBe(next));
  });

  it("前の続きを知らないページがつなぐと、前の命令を渡さずに、実行されたか分からない誤りを返し、口から作り直す", async () => {
    const { url, page } = await openPage();
    holds = "Input.dispatchMouseEvent";
    const moving = page.mouse.move(30, 40).catch((error: unknown) => String(error));
    await vi.waitFor(() => expect(held).not.toBeNull());
    world.cut();
    await unlinked();
    world.reload();
    const sent = world.requests.length;
    const next = await world.connect(connectionId(1));
    expect(next.url).not.toBe(url);
    expect(await moving).toContain("実行されたかは分かりません");
    expect(world.requests.slice(sent)).toEqual([{ op: "tabs" }]);
    expect(world.links.size()).toBe(1);
  });

  it("フロントが終わらせたら、つなぎ直しを待たずに、口と中継を止める", async () => {
    await openPage();
    world.finish();
    await vi.waitFor(() => expect(world.links.size()).toBe(0));
    await vi.waitFor(async () => expect(await world.state()).toBeNull());
    await unlinked();
  });

  it("決めた時間のうちに戻らなければ、口を止め、待っている命令に、実行されたか分からない誤りを返す", async () => {
    const { page } = await openPage();
    holds = "Input.dispatchMouseEvent";
    const moving = page.mouse.move(30, 40).catch((error: unknown) => String(error));
    await vi.waitFor(() => expect(held).not.toBeNull());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      world.cut();
      await unlinked();
      vi.advanceTimersByTime(BROWSER_RESUME_MS);
      expect(world.links.size()).toBe(1);
      vi.advanceTimersByTime(BROWSER_RESUME_MS);
      expect(world.links.size()).toBe(0);
      expect(await moving).toContain("実行されたかは分かりません");
      await vi.waitFor(async () => expect(await world.state()).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it("途切れている間に close を打つと、つなぎ直したフロントへ使い終わったことを知らせ、口を起こし直さない", async () => {
    const { url } = await world.connect(connectionId(1));
    world.cut();
    await unlinked();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect((await fetch(url.replace(/^ws:/, "http:"), { method: "DELETE" })).status).toBe(204);
      vi.advanceTimersByTime(3_000);
      await vi.waitFor(async () => expect(await world.state()).toBeNull());
    } finally {
      vi.useRealTimers();
    }
    world.reconnect(connectionId(1));
    await vi.waitFor(() => expect(world.requests.at(-1)).toEqual({ op: "finish" }));
    await vi.waitFor(() => expect(world.links.size()).toBe(0));
    expect(world.execs).toHaveLength(1);
  });
});

describe("コンテナの中の nd-browser", () => {
  let root: string;
  let world: BrowserWorld;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "nd-browser-command-")));
    await mkdir(join(root, ".config", "nd-relay"), { recursive: true });
    await writeFile(join(root, ".config", "nd-relay", "container-id"), SESSION);
    await mkdir(join(root, "relay", SESSION), { recursive: true });
    world = await createBrowserWorld(fakeExtension());
  });
  afterEach(async () => {
    await world.close();
    await rm(root, { recursive: true, force: true });
  });

  /** コマンドを打つ。outcome は nd ランタイムが書き戻す結果で、頼みを受けた後に asked を呼ぶ */
  async function command(args: readonly string[], outcome?: BrowserConnectionOutcome, asked: () => Promise<unknown> = async () => undefined) {
    const [out, err, seen]: [string[], string[], unknown[]] = [[], [], []];
    const dir = join(root, "relay", SESSION, "browser-connections");
    const sleep = async (): Promise<void> => {
      for (const name of (await readdir(dir).catch(() => [])).filter((one) => one.endsWith(".request"))) {
        if (outcome === undefined) continue;
        seen.push(JSON.parse(await readFile(join(dir, name), "utf8")));
        await asked();
        await writeFile(join(dir, name.replace(/\.request$/, ".result")), JSON.stringify(outcome));
      }
    };
    const io = { home: root, out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as unknown as Io;
    const code = await ndBrowserCommand(args, io, { relayRoot: join(root, "relay"), statePath: world.statePath, pollMs: 1, waitMs: 5, sleep });
    return { code, out: out.join("\n"), err: err.join("\n"), seen };
  }
  const CONNECT = ["connect", "--origin", ORIGIN, "--purpose", "注文の一覧を確かめる"];
  const asked = { result: "asked", connection_id: connectionId(1) } as BrowserConnectionOutcome;

  it("connect は目的とオリジンだけを頼み、つながると URL を返す。status も同じ URL を返し、close で切れる", async () => {
    let state: BrowserState | null = null;
    const connected = await command(CONNECT, asked, async () => {
      state = await world.connect(connectionId(1));
    });
    const { url } = state as unknown as BrowserState;
    expect(connected).toMatchObject({ code: 0, err: "", seen: [{ request_id: expect.any(String), purpose: "注文の一覧を確かめる", origins: [ORIGIN] }] });
    expect(connected.out).toContain(url);
    expect((await command(["status"])).out).toContain(url);

    expect(await command(["close"])).toMatchObject({ code: 0, err: "" });
    await vi.waitFor(() => expect(world.links.size()).toBe(0));
    // 途中で切れたのではないと分かるよう、切る前に使い終わったことを知らせる
    expect(world.requests.at(-1)).toEqual({ op: "finish" });
    await vi.waitFor(async () => expect(await world.state()).toBeNull());
    expect(await command(["status"], { result: "status", ended: null, waiting: false })).toMatchObject({ code: 1, err: "接続していません" });
    expect((await command(["close"])).code).toBe(1);
  });

  it("つながっている接続へオリジンを足す頼みは、待たずに今の URL を返す", async () => {
    const { url } = await world.connect(connectionId(1));
    const added = await command(CONNECT, asked);
    expect(added.code).toBe(0);
    expect(added.out).toContain("どのサイトも");
    expect(added.out).toContain(url);
  });

  it("--origin を省くと、空のオリジンで頼む", async () => {
    const { seen } = await command(["connect", "--purpose", "x"], { result: "unavailable" });
    expect(seen).toMatchObject([{ purpose: "x", origins: [] }]);
  });

  it("本人がまだ押していなければ、つながっていないと返す。口の止まった控えが残っていても同じ", async () => {
    await mkdir(join(world.statePath, ".."), { recursive: true });
    await writeFile(world.statePath, JSON.stringify({ connection_id: connectionId(1), url: `ws://127.0.0.1:1/${"A".repeat(43)}` }));
    const waiting = await command(CONNECT, asked);
    expect([waiting.code, waiting.out]).toEqual([1, ""]);
    expect(waiting.err).toContain("会話のカードで許可する");
    expect((await command(["status"])).code).toBe(1);
  });

  it("切れた後の status は、直前に切れた理由と時刻と次にすることを出す。許可を待つ頼みがあれば、待つよう伝える", async () => {
    const at = "2026-12-25T01:02:03.000Z";
    const ended = await command(["status"], { result: "status", ended: { reason: "idle", ended_at: at }, waiting: false });
    expect(ended).toMatchObject({ code: 1, out: "", seen: [{ request_id: expect.any(String), op: "status" }] });
    expect(ended.err).toContain(at);
    expect(ended.err).toContain("今は、時間では切れません");
    expect(ended.err).toContain("nd-browser connect で頼み直して");

    const waiting = await command(["status"], { result: "status", ended: { reason: "lost", ended_at: at }, waiting: true });
    expect(waiting.err).toContain("中継の接続が切れました");
    expect(waiting.err).toContain("頼み直さずに待って");
  });

  it("使い終わって切った後の status は、利用者が切ったとは伝えない", async () => {
    const { err } = await command(["status"], { result: "status", ended: { reason: "finished", ended_at: "2026-12-25T01:02:03.000Z" }, waiting: false });
    expect(err).toContain("nd-browser close で使い終わりました");
    expect(err).not.toContain("利用者が");
  });

  it("オリジンが上限の 100 個を超えても断らず、後に書いたものを頼む", async () => {
    const origins = Array.from({ length: 101 }, (_, n) => `https://a${String(n)}.example.com`);
    const { seen } = await command(["connect", ...origins.flatMap((origin) => ["--origin", origin]), "--purpose", "x"], { result: "unavailable" });
    expect(seen).toMatchObject([{ origins: origins.slice(1) }]);
  });

  it.each<[string, BrowserConnectionOutcome | undefined, string]>([
    ["答えない前の版の nd ランタイム", undefined, ""],
    ["操作を持たない前の版の API", { result: "unavailable" }, ": PC の Chrome への接続は、この nd-factory ではまだ使えません。次にすること: できることはありません"],
  ])("%s でも、status は理由を読めなかったことを添えて終わる", async (_name, outcome, why) => {
    const { code, err } = await command(["status"], outcome);
    expect(code).toBe(1);
    expect(err).toBe(`接続していません\n直前の接続が切れた理由は読めませんでした${why}`);
  });

  it.each<[BrowserConnectionOutcome, string]>([
    [{ result: "unavailable" }, "まだ使えません"],
    [{ result: "restart" }, "再起動"],
    [{ result: "failed", status: 400 }, "400"],
  ])("断られたら、理由を返して終わる: %j", async (outcome, text) => {
    const refused = await command(CONNECT, outcome);
    expect([refused.code, refused.out]).toEqual([1, ""]);
    expect(refused.err).toContain(text);
  });

  it.each([[[]], [["cookies"]], [["status", "x"]], [["connect"]], [["connect", "--origin", ORIGIN]], [["connect", "--origin", `${ORIGIN}/path`, "--purpose", "x"]], [["connect", "--purpose", " "]]])("引数の誤りは、頼まずに終了コード 2 で返す: %j", async (args) => {
    const wrong = await command(args, asked);
    expect([wrong.code, wrong.seen]).toEqual([2, []]);
    expect(wrong.err).toContain("使い方");
  });
});

/** 常駐の全体を動かすので、混んだマシンでは既定の 5 秒を超えることがある */
const RUN_TIMEOUT_MS = 30_000;

describe("runCommand: nd-browser の頼みと接続の指示", () => {
  let h: Harness | undefined;
  let world: BrowserWorld | undefined;
  afterEach(async () => {
    await h?.cleanup();
    await world?.close();
    h = undefined;
    world = undefined;
  });

  const CONTAINER = sessionNames(SESSION, MACHINE_ID).container;
  const relayRoot = (): string => join(h!.root, "browser-relay");
  const REQUEST_ID = "01890a5d-ac96-474b-8cce-000000000001";
  /** セッションが 1 つ動いている docker。共有の場所のパスを渡された sh だけを、一時のディレクトリで本物に打つ（session-messages.test.ts と同じ） */
  const docker: CommandRunner = async (args, opts) => {
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "version") return ok("29.0.0");
    if (args[0] === "ps") return ok(args.some((arg) => arg.includes("consult-branch")) ? "" : `${SESSION} running`);
    if (args[0] === "container" && args.at(-1) === CONTAINER) return ok(`id-${CONTAINER} ${MACHINE_ID} session`);
    const at = args.indexOf("sh");
    if (args[0] === "exec" && at > 0 && args.some((arg) => arg.startsWith("/nd-relay/"))) return await createCommandRunner("sh", process.env)(args.slice(at + 1).map((arg) => arg.replace(/^\/nd-relay(?=\/)/, relayRoot())), opts);
    return { code: 1, stdout: "", stderr: "" };
  };
  /** コンテナの中で nd-browser connect が頼みを書いた様子。結果を読む関数を返す */
  const ask = async (requestId = REQUEST_ID): Promise<() => Promise<unknown>> => {
    const dir = join(relayRoot(), SESSION, "browser-connections");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${requestId}.request`), JSON.stringify({ request_id: requestId, purpose: "注文の一覧を確かめる", origins: [ORIGIN] }));
    return async () => JSON.parse(await readFile(join(dir, `${requestId}.result`), "utf8")) as unknown;
  };
  const answered = (times = 1) => (): boolean => h!.io.err.filter((line) => line.includes("browser_connection_asked")).length >= times;
  const known = { state: { session_generations: [{ session_id: SESSION, generation: 3 }] } };

  it("頼みを、セッションの世代を添えて API へ送り、接続の ID を書き戻す。目的とオリジンはログに書かない", async () => {
    h = await createHarness(known);
    h.server.fixed.set("browser_connections/create", { status: 200, body: { connection_id: connectionId(1), request_interval_seconds: 2 } });
    const read = await ask();
    h.start({ sessionDocker: docker });
    await h.runUntil(answered());
    expect(await read()).toEqual({ result: "asked", connection_id: connectionId(1) });
    const sent = h.server.http.requests.filter(({ path }) => path.endsWith("/browser_connections/create"));
    expect(sent.map(({ body }) => browserConnectionsCreateRequest.parse(JSON.parse(body.toString("utf8"))))).toEqual([{ session_id: SESSION, generation: 3, purpose: "注文の一覧を確かめる", origins: [ORIGIN] }]);
    expect(h.io.err.join("\n")).not.toMatch(/staging\.example\.com|注文/);
  }, RUN_TIMEOUT_MS);

  it.each([
    ["フィーチャートグルが Off", { type: "about:blank", status: 404, reason: "feature_disabled" }],
    ["操作をまだ持たない", { type: "about:blank", status: 404 }],
  ])("API が断れば（%s）、使えないと返す。ほかのやり取りは続き、次の頼みも待たせない", async (_name, body) => {
    h = await createHarness(known);
    h.server.fixed.set("browser_connections/create", { status: 404, body });
    const first = await ask();
    h.start({ sessionDocker: docker });
    await h.runUntil(answered());
    expect(await first()).toEqual({ result: "unavailable" });

    // ログは同じ種類を 1 分に 1 回しか書かないので、次の頼みは書き戻しで見る
    const second = await ask("01890a5d-ac96-474b-8cce-000000000002");
    await h.runFor(20_000);
    expect(await second()).toEqual({ result: "unavailable" });
    const heartbeats = h.server.heartbeats.length;
    await h.runUntil(() => h!.server.heartbeats.length > heartbeats);
    expect(h.io.err.join("\n")).not.toContain("send_failed");
  }, RUN_TIMEOUT_MS);

  it("セッションが見つからないと断られたら、使えないとは伝えず、理由を返す", async () => {
    h = await createHarness(known);
    h.server.fixed.set("browser_connections/create", { status: 404, body: { type: "about:blank", status: 404, reason: "not_found" } });
    const read = await ask();
    h.start({ sessionDocker: docker });
    await h.runUntil(answered());
    expect(await read()).toEqual({ result: "failed", status: 404, reason: "not_found" });
  }, RUN_TIMEOUT_MS);

  it("切れた理由の頼みを API へ送り、理由と時刻を書き戻す", async () => {
    h = await createHarness();
    const answer = { ended: { reason: "idle", ended_at: "2026-12-25T01:02:03.000Z" }, waiting: false };
    h.server.fixed.set("browser_connections/get", { status: 200, body: { ...answer, request_interval_seconds: 2 } });
    const dir = join(relayRoot(), SESSION, "browser-connections");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${REQUEST_ID}.request`), JSON.stringify({ request_id: REQUEST_ID, op: "status" }));
    h.start({ sessionDocker: docker });
    await h.runUntil(answered());
    expect(JSON.parse(await readFile(join(dir, `${REQUEST_ID}.result`), "utf8"))).toEqual({ result: "status", ...answer });
    const sent = h.server.http.requests.filter(({ path }) => path.endsWith("/browser_connections/get"));
    expect(sent.map(({ body }) => JSON.parse(body.toString("utf8")) as unknown)).toEqual([{ session_id: SESSION }]);
  }, RUN_TIMEOUT_MS);

  it("世代が分からないセッションでは、API へ送らずに再起動を求める", async () => {
    h = await createHarness();
    const read = await ask();
    h.start({ sessionDocker: docker });
    await h.runUntil(answered());
    expect(await read()).toEqual({ result: "restart" });
    expect(h.server.paths.some((path) => path.endsWith("/browser_connections/create"))).toBe(false);
  }, RUN_TIMEOUT_MS);

  it("つなげることを API へ知らせ、接続の指示を受けたら、中継へつないでセッションのコンテナの中の口を起こす。指示の世代は起こし直しても残る", async () => {
    h = await createHarness();
    const stop = { session_id: SESSION, generation: 4, kind: "stop", repository: "acme/web", branch: null, confirmed: null } as unknown as SessionInstruction;
    const browser = { session_id: SESSION, connection_id: connectionId(1), relay_url: "wss://relay.example.com/acme-test-ws", ticket: TICKET };
    h.server.sessionInstructions = [stop];
    h.server.fixed.set("session_instructions/list", { status: 200, body: { instructions: [stop], browsers: [browser], request_interval_seconds: 2 } });
    const [linked, execs]: [unknown[], (readonly string[])[]] = [[], []];
    const relay = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    h.start({
      sessionDocker: docker,
      editorConnect: (url, ticket) => {
        linked.push([url, ticket]);
        return new WebSocket(`ws://127.0.0.1:${(relay.address() as { port: number }).port}`);
      },
      editorExec: async (args) => {
        execs.push(args);
        return { stream: new PassThrough(), kill: () => undefined };
      },
    });
    const ports = (): (readonly string[])[] => execs.filter((args) => args.includes("browser-port"));
    await h.runUntil(() => ports().length > 0);
    expect(linked[0]).toEqual([browser.relay_url, TICKET]);
    expect(ports()[0]).toEqual(["exec", "--interactive", "--user", "node", `id-${CONTAINER}`, "bash", "/opt/nd-session/session.sh", "browser-port", connectionId(1)]);
    const asked = h.server.http.requests.find(({ path }) => path.endsWith("/session_instructions/list"));
    expect(sessionInstructionsRequest.parse(JSON.parse(asked!.body.toString("utf8"))).browsers).toBe(true);
    expect((await readRunState(h.dir)).session_generations).toEqual([{ session_id: SESSION, generation: 4 }]);
    expect(h.io.err.join("\n")).not.toContain(TICKET);
    relay.close();
  }, RUN_TIMEOUT_MS);
});
