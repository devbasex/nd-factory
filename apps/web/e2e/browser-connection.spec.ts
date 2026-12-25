import AxeBuilder from "@axe-core/playwright";
import { connectionSignatureText } from "@nd-factory/contracts/browser-extension";
import { type Browser, type BrowserContext, chromium, expect, type Page, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type BrowserRelay, type ContainerSide, serveBrowserRelay, TICKET } from "./support/browser-relay.ts";
import { downloadExtension, openDownloadedChrome, openExtensionChrome, pressScope, withoutFolderPicker } from "./support/chrome-extension.ts";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, signInSaved, stubNetwork } from "./support/network.ts";
import { type Delivery, releases, serve } from "./support/releases.ts";

// 会話のカードと帯から手元の Chrome へつなぎ、コンテナの中から操作して切るまで（#2265。docs/nd-factory/local-browser.md の「どのテストで確かめるか」）。
// フロント・Worker・拡張機能・nd ランタイムのつなぎ・CDP の口は本物で、API と中継だけが偽物である

type Row = Record<string, unknown>;
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e265";
const CONNECTION = "bcn_01935b4e-7c2a-7d10-8f3e-00000000bc01";
const SESSION = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;
/** 5 秒ごとの読み直しの、次の 1 回を待つ長さ（ミリ秒） */
const NEXT_READ = 10_000;
const PURPOSE = "注文の一覧の表示を確認する";

// 枠のチームで絞っても残るよう、枠が読むプロジェクトの見本にあるものにする
const PROJECTS = (JSON.parse(readFileSync(new URL("../../../packages/contracts/generated/dummy/projects.list.json", import.meta.url), "utf8")) as { normal: { items: Row[] }[] }).normal[0]!;
const container = { machine_id: MACHINE, session_id: SES, project_id: PROJECTS.items[0]!["project_id"], repository: "acme/web", branch: "main", name: null, state: "running", step: null, problem: null, unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: CREATED_AT, updated_at: CREATED_AT };

async function isSigned(publicKey: string, text: string, signature: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", Buffer.from(publicKey, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(signature, "base64url"), new TextEncoder().encode(text));
}

type Api = { world: LocalWorld; connection: Row; container: ContainerSide | null };

/** 頼みを 1 つ持つ作り物の API。`on` はフィーチャートグル local_browser、`origins` は AI が頼んだサイト */
function apiOf(on: boolean, origins: string[], relay: BrowserRelay | null, webOrigin: string): Api {
  const browsers: Row[] = [];
  let used = 0;
  const challengeOf = (n: number) => String(n).padStart(43, "c");
  const connection: Row = { machine_id: MACHINE, session_id: SES, connection_id: CONNECTION, purpose: PURPOSE, origins, state: "requested", challenge: challengeOf(0), end_reason: null, created_at: CREATED_AT, updated_at: new Date().toISOString(), local_browser_id: null, opened_at: null };
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1" }) });
  const api: Api = { world, connection, container: null };
  world.replies = {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "local_browser", on }] } },
    "projects.list": PROJECTS,
    "session_containers.list": listOf([container]),
    "local_browsers.list": () => listOf(browsers),
    "local_browsers.create": ({ idempotency_key: _key, ...item }: Row) => {
      const row = { ...item, local_browser_id: "lbr_01935b4e-7c2a-7d10-8f3e-00000000f801", origins: [], created_at: CREATED_AT, last_used_at: null, version: 1 };
      browsers.push(row);
      return { ok: true, item: row };
    },
    "browser_connections.list": () => listOf([{ ...connection }]),
    "browser_connections.open": ({ challenge, signature, local_browser_id }: Row) => {
      if (challenge !== connection["challenge"]) return { ok: false, status: 409, reason: "browser_challenge_used" };
      signatures.push(isSigned(String(browsers[0]!["public_key"]), connectionSignatureText(webOrigin, CONNECTION, String(challenge)), String(signature)));
      used += 1;
      Object.assign(connection, { state: "open", challenge: challengeOf(used), end_reason: null, local_browser_id, opened_at: CREATED_AT });
      const container = relay!.instruct(SES, CONNECTION);
      api.container = container;
      // 本物の API と同じく、中継が切れた接続は切れたものとして返す
      void container.ended.then(() => {
        if (api.container === container && connection["state"] === "open") Object.assign(connection, { state: "closed", end_reason: "lost", updated_at: new Date().toISOString() });
      });
      const soon = new Date(Date.now() + 60_000).toISOString();
      return { ok: true, item: { connection_id: CONNECTION, session_id: SES, origins: connection["origins"], relay_url: relay!.url, ticket: TICKET, ticket_expires_at: soon, link_expires_at: soon } };
    },
    "browser_connections.extend": { ok: true, item: { connection_id: CONNECTION, link_expires_at: CREATED_AT } },
    "browser_connections.close": ({ reason }: Row) => {
      Object.assign(connection, { state: "closed", end_reason: reason, updated_at: new Date().toISOString() });
      relay?.cut();
      return { ok: true, item: { connection_id: CONNECTION } };
    },
  };
  return api;
}
/** 届いた署名が、登録した公開鍵とこのフロントのオリジンに合ったか */
let signatures: Promise<boolean>[] = [];

const openSignedIn = (page: Page, path: string) => page.goto(path);

/** 同じ Chromium のほかのページでサインインしてあれば、`enter` に `openSignedIn` を渡して開くだけにする */
async function openSession(page: Page, { world }: Api, enter: (page: Page, path: string) => Promise<unknown> = signIn): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  await enter(page, SESSION);
  // 拡張機能を束ねるテストが並ぶと、初めの読み込みに 5 秒より長く掛かることがある
  await expect(page.locator(".nd-composer")).toBeVisible({ timeout: 15_000 });
}

const card = (page: Page) => page.locator('[data-part="browser-card"]');
const bar = (page: Page) => page.locator('[data-part="browser-bar"]');
const sent = ({ world }: Api, name: string) => world.calls.filter((call) => call.name === name).map(({ item }) => item);

async function sound(page: Page, part: string): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include(`[data-part="${part}"]`).analyze()).violations).toEqual([]);
}

/** 操作されるサイト。届いた要求のパスを数える */
async function serveSite(host: string): Promise<{ origin: string; hits: string[]; server: Server }> {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    if (request.url !== "/favicon.ico") hits.push(request.url!);
    response.setHeader("content-type", "text/html").end(`<!doctype html><title>${host}</title><button onclick="this.textContent = 'clicked'">press</button>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://${host}:${(server.address() as AddressInfo).port}`, hits, server };
}

test.describe("拡張機能を入れた Chromium", () => {
  let context: BrowserContext;
  let relay: BrowserRelay;
  let sites: Awaited<ReturnType<typeof serveSite>>[];
  let inContainer: Browser | null = null;
  let delivery: Delivery | null = null;

  test.beforeEach(async ({ baseURL, viewport, locale }) => {
    signatures = [];
    sites = await Promise.all([serveSite("staging.localhost"), serveSite("other.localhost")]);
    relay = await serveBrowserRelay();
    context = await openExtensionChrome({ baseURL, viewport, locale, args: ["--ignore-certificate-errors"] });
  });
  test.afterEach(async () => {
    await inContainer?.close();
    inContainer = null;
    await context.close();
    await delivery?.close();
    delivery = null;
    relay.close();
    for (const { server } of sites) server.close().closeAllConnections();
  });

  /** カードから初めてつなぎ、拡張機能の窓で許す */
  async function connect(page: Page): Promise<void> {
    const opened = context.waitForEvent("page");
    await card(page).getByRole("button", { name: "接続", exact: true }).click();
    await pressScope(await opened, "allow");
    await expect(bar(page)).toBeVisible();
  }

  test("カードからつなぎ、コンテナから開く・クリック・スクリーンショットを通し、帯の「切断」の 1 回で切り、「再接続」の 1 回で戻る", async ({ baseURL }) => {
    const [staging, other] = sites as [(typeof sites)[0], (typeof sites)[0]];
    const page = context.pages()[0]!;
    const api = apiOf(true, [staging.origin], relay, baseURL!);
    await openSession(page, api);
    await expect(card(page)).toContainText(PURPOSE);
    await expect(card(page)).toContainText(staging.origin);
    await sound(page, "browser-card");

    const opened = context.waitForEvent("page");
    await card(page).getByRole("button", { name: "接続", exact: true }).click();
    const scopeWindow = await opened;
    await expect(card(page)).toContainText("拡張機能のウィンドウ");
    await expect.poll(() => relay.frames.length).toBeGreaterThan(2);
    // 本人が窓で許すまで、コンテナの側はつながったことにならず、帯も出ない
    expect(api.container!.hasUrl()).toBe(false);
    await expect(bar(page)).toHaveCount(0);
    await pressScope(scopeWindow, "allow");
    await expect(bar(page)).toContainText(staging.origin);
    await expect(card(page)).toHaveCount(0);
    expect(await Promise.all(signatures)).toEqual([true]);
    expect(relay.tickets).toEqual([TICKET]);
    expect(page.url()).not.toContain(TICKET);

    inContainer = await chromium.connectOverCDP(await api.container!.url);
    const tab = await inContainer.contexts()[0]!.newPage();
    await tab.goto(staging.origin);
    await tab.getByRole("button").click();
    await expect(tab.getByRole("button")).toHaveText("clicked");
    expect((await tab.screenshot({ type: "jpeg" })).subarray(0, 2).toString("hex")).toBe("ffd8");
    await expect(bar(page)).toContainText("タブ 1");
    await sound(page, "browser-bar");

    // 許していないサイトと、フロント自身は開けない
    for (const url of [other.origin, baseURL!]) await expect(tab.goto(url)).rejects.toThrow();
    expect(other.hits).toEqual([]);
    // 中継には、開いた URL も中身も読める形で通らない
    expect(relay.frames.filter((frame) => frame.includes("staging") || frame.includes("clicked"))).toEqual([]);

    await bar(page).getByRole("button", { name: "切断" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(bar(page)).toHaveCount(0);
    await api.container!.ended;
    expect(sent(api, "browser_connections.close")).toEqual([{ machine_id: MACHINE, session_id: SES, connection_id: CONNECTION, reason: "page" }]);

    // 前に許した範囲なので、窓は出ない
    await card(page).getByRole("button", { name: "再接続" }).click();
    await expect(bar(page)).toBeVisible();
    expect(await Promise.all(signatures)).toEqual([true, true]);
    expect(sent(api, "local_browsers.create")).toHaveLength(1);
    expect(context.pages().filter((one) => one.url().endsWith("/scope.html"))).toEqual([]);
  });

  test("ほかの会話へ移っても続き、読み直すと切れて「再接続」を出す", async ({ baseURL }) => {
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    await openSession(page, api);
    await connect(page);
    await api.container!.url;
    await page.evaluate(() => {
      history.pushState(null, "", "/approvals");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page).toHaveURL(/\/approvals/);
    await page.goBack();
    await expect(bar(page)).toBeVisible();

    await page.reload();
    await api.container!.ended;
    await expect(card(page)).toContainText("Chrome との接続が切れました", { timeout: NEXT_READ });
    await expect(bar(page)).toHaveCount(0);
    await card(page).getByRole("button", { name: "再接続" }).click();
    await expect(bar(page)).toContainText("AI が Chrome を操作できます");
  });

  test("別のページで接続すると、カードが消えて帯が 1 つ出て、その「切断」で切れる", async ({ baseURL }) => {
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    await openSession(page, api);
    const other = await context.newPage();
    await openSession(other, api, openSignedIn);
    await expect(card(other)).toBeVisible();
    await page.bringToFront();
    await connect(page);
    await api.container!.url;

    await other.bringToFront();
    await expect(card(other)).toHaveCount(0, { timeout: NEXT_READ });
    await expect(bar(other)).toHaveCount(1);
    await expect(bar(other).locator("p")).toHaveText("別のページで Chrome に接続しています");
    await sound(other, "browser-bar");

    await bar(other).getByRole("button", { name: "切断" }).click();
    await api.container!.ended;
    await expect(bar(other)).toHaveCount(0);
    await expect(card(other).getByRole("button", { name: "再接続" })).toBeVisible();
    expect(sent(api, "browser_connections.close")).toEqual([{ machine_id: MACHINE, session_id: SES, connection_id: CONNECTION, reason: "page" }]);
    await page.bringToFront();
    await expect(bar(page)).toHaveCount(0);
    await expect(card(page)).toContainText("Chrome との接続が切れました");
  });

  test("拡張機能と話せないページは、つながっている間はインストールの手順を出さず、つないだページを閉じると切れたと出す", async ({ page: plain, baseURL }) => {
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    await openSession(plain, api);
    const guide = plain.locator('[data-part="install-guide"]');
    await expect(guide).toBeVisible();
    await openSession(page, api);
    await connect(page);
    await api.container!.url;
    await expect(bar(plain)).toContainText("別のページで Chrome に接続しています", { timeout: NEXT_READ });
    await expect(guide).toHaveCount(0);
    await expect(card(plain)).toHaveCount(0);

    // 最後のページを閉じると Chromium ごと終わるので、空のページを残す
    await context.newPage();
    await page.close();
    await api.container!.ended;
    await expect(card(plain)).toContainText("Chrome との接続が切れました", { timeout: NEXT_READ });
    await expect(guide).toBeVisible();
    await expect(bar(plain)).toHaveCount(0);
  });

  test("操作が続いている間は、新しい版への切り替えで読み直さず、操作が止まると切り替わる", async ({ viewport, locale }) => {
    test.skip(viewport?.width !== 1280, "幅で変わる振る舞いではない");
    // 時計を送る回数が多く、拡張機能も束ね直すので、負荷のある機械では既定の 30 秒を超える
    test.setTimeout(90_000);
    const [first, next] = await releases(2);
    delivery = await serve(first!, { loginReady: true });
    await context.close();
    context = await openExtensionChrome({ baseURL: delivery.url, viewport, locale, args: ["--ignore-certificate-errors"], serviceWorkers: "allow" });
    await context.clock.install();
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, delivery.url);
    await openSession(page, api, signInSaved);
    // Service Worker の受け持ちが決まるまで待つ
    await page.reload();
    await connect(page);
    inContainer = await chromium.connectOverCDP(await api.container!.url);
    const tab = await inContainer.contexts()[0]!.newPage();
    await tab.goto(sites[0]!.origin);

    await page.evaluate(() => void Object.assign(window, { ndMark: true }));
    const marked = () => page.evaluate(() => "ndMark" in window);
    delivery.deploy(next!);
    await page.evaluate(async () => void (await (await navigator.serviceWorker.ready).update()));
    await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.ready).waiting !== null)).toBe(true);
    const pass30s = async () => {
      await page.clock.fastForward(30_000);
      await page.waitForTimeout(100);
    };
    for (let i = 0; i < 10; i += 1) {
      await tab.getByRole("button").click();
      await pass30s();
    }
    expect(await marked()).toBe(true);
    await expect(bar(page)).toBeVisible();

    for (let i = 0; i < 4; i += 1) await pass30s();
    await expect.poll(() => marked().catch(() => true), { timeout: 20_000 }).toBe(false);
    await api.container!.ended;
    await expect(card(page).getByRole("button", { name: "再接続" })).toBeVisible({ timeout: 15_000 });
  });

  test("拡張機能の窓で断ると、つながらず、断ったことを API へ伝える", async ({ baseURL }) => {
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    await openSession(page, api);
    const opened = context.waitForEvent("page");
    await card(page).getByRole("button", { name: "接続", exact: true }).click();
    const scopeWindow = await opened;
    // コンテナの側が中継につながってから断る
    await expect.poll(() => relay.frames.length).toBeGreaterThan(2);
    await pressScope(scopeWindow, "refuse");
    await expect(card(page)).toContainText("接続しませんでした");
    await expect.poll(() => sent(api, "browser_connections.close")).toEqual([expect.objectContaining({ reason: "refused" })]);
    await api.container!.ended;
    expect(api.container!.hasUrl()).toBe(false);
  });
});

test("フィーチャートグル local_browser が Off なら、頼みがあっても、カードも帯も出さず、操作も呼ばない", async ({ page, baseURL }) => {
  const api = apiOf(false, ["https://staging.example.com"], null, baseURL!);
  await openSession(page, api);
  await expect.poll(() => sent(api, "feature_flags.get").length).toBeGreaterThan(0);
  await expect.poll(() => sent(api, "local_messages.list").length).toBeGreaterThan(1);
  await expect(card(page)).toHaveCount(0);
  await expect(bar(page)).toHaveCount(0);
  expect(api.world.calls.filter(({ name }) => /^(browser_connections|local_browsers)\./.test(name))).toEqual([]);
});

test("フォルダーに書けないブラウザーでは、カードの案内から取得した zip を Chromium に読み込み、アイコンから許可すると、登録まで済んで「接続」が出る", async ({ page, baseURL, viewport, locale }) => {
  const origins = ["https://staging.example.com"];
  await withoutFolderPicker(page);
  await openSession(page, apiOf(true, origins, null, baseURL!));
  const extension = await downloadExtension(card(page).locator('[data-part="install-guide"]'));
  const { context, allow } = await openDownloadedChrome(extension, { baseURL, viewport, locale });
  try {
    const opened = context.pages()[0]!;
    const api = apiOf(true, origins, null, baseURL!);
    await openSession(opened, api);
    await expect(card(opened).locator('[data-part="install-guide"]')).toBeVisible();
    await allow(opened);
    await expect.poll(() => sent(api, "local_browsers.create")).toHaveLength(1);
    await expect(card(opened).getByRole("button", { name: "接続", exact: true })).toBeEnabled();
    // 登録だけを行い、本人が押すまで接続しない
    expect(sent(api, "browser_connections.open")).toEqual([]);
  } finally {
    await context.close();
  }
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`拡張機能が無ければ、「接続」の代わりにインストールの案内を出し、崩れない（${colorScheme}）`, async ({ page, baseURL }) => {
    await page.emulateMedia({ colorScheme });
    const api = apiOf(true, ["https://staging.example.com", "https://a-very-long-host-name.for-the-narrow-screen.staging.example.com"], null, baseURL!);
    await openSession(page, api);
    await expect(card(page).locator('[data-part="install-guide"]')).toContainText("拡張機能「nd-factory Chrome 接続」のアイコン");
    await expect(card(page).locator('[data-part="install-guide"]')).not.toContainText(/\bgit\b|Node\.js|\bnpm\b|ターミナル|リポジトリ/i);
    await expect(card(page).getByRole("button", { name: "接続", exact: true })).toHaveCount(0);
    await sound(page, "browser-card");
    await card(page).getByRole("button", { name: "接続しない" }).click();
    await expect(card(page)).toContainText("Chrome に接続しませんでした");
    expect(sent(api, "browser_connections.close")).toEqual([{ machine_id: MACHINE, session_id: SES, connection_id: CONNECTION, reason: "refused" }]);
  });
}
