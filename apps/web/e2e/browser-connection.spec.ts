import AxeBuilder from "@axe-core/playwright";
import { connectionSignatureText } from "@nd-factory/contracts/browser-extension";
import { type Browser, type BrowserContext, chromium, expect, type Page, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type BrowserRelay, type ContainerSide, serveBrowserRelay, TICKET } from "./support/browser-relay.ts";
import { downloadExtension, newFolder, openDownloadedChrome, openExtensionChrome, pressScope, withoutFolderPicker } from "./support/chrome-extension.ts";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, signInSaved, stubNetwork } from "./support/network.ts";
import { type Delivery, releases, serve } from "./support/releases.ts";

// 会話のカードと帯から手元の Chrome へつなぎ、コンテナの中から操作して切るまでと、途中で切れたことのトースト（#2265・#2468。docs/nd-factory/local-browser.md の「どのテストで確かめるか」）。
// フロント・Worker・拡張機能・nd ランタイムのつなぎ・CDP の口は本物で、API と中継だけが偽物である

type Row = Record<string, unknown>;
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e265";
const CONNECTION = "bcn_01935b4e-7c2a-7d10-8f3e-00000000bc01";
const SESSION = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;
const PAGE = `/m/${MACHINE}/c/${SES}/browser`;
const NAME = "ログインの改善";
/** 一覧を読み直す間隔（ミリ秒） */
const READ_EVERY = 5_000;
/** 読み直しの、次の 1 回を待つ長さ（ミリ秒） */
const NEXT_READ = 2 * READ_EVERY;
const PURPOSE = "注文の一覧の表示を確認する";

// 枠のチームで絞っても残るよう、枠が読むプロジェクトの見本にあるものにする
const PROJECTS = (JSON.parse(readFileSync(new URL("../../../packages/contracts/generated/dummy/projects.list.json", import.meta.url), "utf8")) as { normal: { items: Row[] }[] }).normal[0]!;
const container = { machine_id: MACHINE, session_id: SES, project_id: PROJECTS.items[0]!["project_id"], repository: "acme/web", branch: "main", name: null, state: "running", step: null, problem: null, unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: CREATED_AT, updated_at: CREATED_AT };

async function isSigned(publicKey: string, text: string, signature: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", Buffer.from(publicKey, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(signature, "base64url"), new TextEncoder().encode(text));
}

type Api = { world: LocalWorld; /** 今の頼みか接続 */ connection: Row; container: ContainerSide | null; /** AI がもう一度頼む。前の接続は一覧に残る */ askAgain(): void; /** つなぎ直しを断る理由。null なら通す */ refusal: string | null; /** `close` が 5xx で通らないか */ isCloseDown: boolean; /** 登録した Chrome */ browsers: Row[] };

/** 頼みを 1 つ持つ作り物の API。`on` はフィーチャートグル local_browser、`origins` は AI が頼んだサイト */
function apiOf(on: boolean, origins: string[], relay: BrowserRelay | null, webOrigin: string): Api {
  const browsers: Row[] = [];
  let used = 0;
  const challengeOf = (n: number) => String(n).padStart(43, "c");
  const past: Row[] = [];
  const connection: Row = { machine_id: MACHINE, session_id: SES, connection_id: CONNECTION, purpose: PURPOSE, origins, state: "requested", challenge: challengeOf(0), end_reason: null, created_at: CREATED_AT, updated_at: new Date().toISOString(), local_browser_id: null, opened_at: null, developer_mode: false };
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1" }) });
  const api: Api = {
    world,
    connection,
    container: null,
    refusal: null,
    isCloseDown: false,
    browsers,
    // 切れた後の頼みは、新しい接続になる
    askAgain: () => {
      past.unshift({ ...connection });
      Object.assign(connection, { connection_id: `${CONNECTION.slice(0, -1)}${past.length + 1}`, state: "requested", challenge: String(past.length).padStart(43, "n"), end_reason: null, local_browser_id: null, updated_at: new Date().toISOString() });
    },
  };
  // 本物の API と同じく、中継が切れた接続は切れたものとして返す
  relay?.onLost(() => void (connection["state"] === "open" && Object.assign(connection, { state: "closed", end_reason: "lost", updated_at: new Date().toISOString() })));
  world.replies = {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "local_browser", on }] } },
    "projects.list": PROJECTS,
    "session_containers.list": listOf([container]),
    "local_browsers.list": () => listOf(browsers),
    "local_browsers.create": ({ idempotency_key: _key, ...item }: Row) => {
      const row = { ...item, local_browser_id: "lbr_01935b4e-7c2a-7d10-8f3e-00000000f801", origins: [], created_at: CREATED_AT, last_used_at: null, version: 1, presence: "closed", chosen_connection_id: null };
      browsers.push(row);
      return { ok: true, item: row };
    },
    "local_browsers.report": ({ local_browser_id, state }: Row) => {
      const browser = browsers.find((one) => one["local_browser_id"] === local_browser_id)!;
      browser["presence"] = state;
      const chosen = browser["chosen_connection_id"];
      return { ok: true, item: { local_browser_id, chosen: chosen === null ? null : { machine_id: MACHINE, session_id: SES, connection_id: chosen } } };
    },
    "browser_connections.choose": ({ connection_id, local_browser_id }: Row) => {
      browsers.find((one) => one["local_browser_id"] === local_browser_id)!["chosen_connection_id"] = connection_id;
      return { ok: true, item: { connection_id, local_browser_id } };
    },
    "browser_connections.get_session": { ok: true, item: { session_id: SES, name: NAME } },
    "browser_connections.list": () => listOf([{ ...connection }, ...past]),
    "browser_connections.open": ({ challenge, signature, local_browser_id, resume }: Row) => {
      if (resume === true && api.refusal !== null) return { ok: false, status: 409, reason: api.refusal };
      if (challenge !== connection["challenge"]) return { ok: false, status: 409, reason: "browser_challenge_used" };
      signatures.push(isSigned(String(browsers[0]!["public_key"]), connectionSignatureText(webOrigin, String(connection["connection_id"]), String(challenge)), String(signature)));
      used += 1;
      Object.assign(connection, { state: "open", challenge: challengeOf(used), end_reason: null, local_browser_id, opened_at: CREATED_AT });
      api.container = relay!.instruct(SES, String(connection["connection_id"]));
      const soon = new Date(Date.now() + 60_000).toISOString();
      return { ok: true, item: { connection_id: connection["connection_id"], session_id: SES, origins: connection["origins"], relay_url: relay!.url, ticket: TICKET, ticket_expires_at: soon, link_expires_at: soon, developer_mode: connection["developer_mode"] } };
    },
    "browser_connections.extend": () => ({ ok: true, item: { connection_id: connection["connection_id"], link_expires_at: CREATED_AT, developer_mode: connection["developer_mode"] } }),
    "browser_connections.close": ({ connection_id, reason }: Row) => {
      if (api.isCloseDown) return { ok: false, status: 503, reason: "unavailable" };
      // 本物の API と同じく、送られた ID の接続だけを切る。ほかのページが送り直した前の接続の「切断」で、新しい頼みを閉じない
      if (connection_id !== connection["connection_id"]) return { ok: true, item: { connection_id } };
      Object.assign(connection, { state: "closed", end_reason: reason, updated_at: new Date().toISOString() });
      relay?.cut();
      return { ok: true, item: { connection_id: connection["connection_id"] } };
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

/** 接続専用のページを開く */
async function openBrowserPage(page: Page, { world }: Api, enter: (page: Page, path: string) => Promise<unknown>): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await enter(page, PAGE);
  await expect(page.locator('[data-part="browser-page"]')).toContainText(NAME, { timeout: 15_000 });
}

const status = (page: Page) => page.locator('[data-part="browser-status"]');
const card = (page: Page) => page.locator('[data-part="browser-card"]');
const bar = (page: Page) => page.locator('[data-part="browser-bar"]');
const toast = (page: Page) => page.locator(".nd-toast");
const LOST = "Chrome との接続が切れました";
const ASKED = "AI が Chrome の操作を求めています";
const sent = ({ world }: Api, name: string) => world.calls.filter((call) => call.name === name).map(({ item }) => item);

/** ページの時計を次の読み直しまで進め、このページが一覧を読み終えるのを待つ。時計は、ページを開く前に `clock.install` で差し替えておく */
async function nextRead(page: Page): Promise<void> {
  const read = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/v1/browser_connections/list"), { timeout: 2 * NEXT_READ });
  await page.clock.fastForward(READ_EVERY);
  await read;
}

/** 一覧を続けて読んだ後も、カードも帯もトーストも出ていない。トーストを出すのは、2 回続けて切れたと読めたとき */
async function staysQuiet(page: Page): Promise<void> {
  await expect(page.locator(".nd-composer")).toBeVisible({ timeout: 15_000 });
  for (let i = 0; i < 3; i += 1) {
    await nextRead(page);
    // トーストは自分で消えるので、消えるのを待たずに、読むたびに見る
    expect(await toast(page).count()).toBe(0);
  }
  await expect(card(page)).toHaveCount(0);
  await expect(bar(page)).toHaveCount(0);
  expect(await toast(page).count()).toBe(0);
}

/** 横にはみ出さず、ボタンが押せる大きさで、1280 px の幅ではカードが 96 px 以下である */
async function compact(page: Page): Promise<void> {
  await sound(page, "browser-card");
  if (page.viewportSize()!.width === 1280) expect((await card(page).boundingBox())!.height).toBeLessThanOrEqual(96);
}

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
    await context.clock.install();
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

  /** 中継が切れ、つなぎ直しも断られて、切れた扱いになるまで進める */
  async function lose(page: Page, api: Api): Promise<void> {
    api.refusal = "state_mismatch";
    relay.cut();
    await expect.poll(() => api.connection["state"]).toBe("closed");
    // ページが切れたと知るのを待つ間も、つなぎ直しの時計を進める
    await expect(async () => {
      await page.clock.fastForward(1_000);
      expect(resumes(api).length).toBeGreaterThan(0);
    }).toPass();
  }
  /** コンテナの中から、新しいタブでサイトを開いて押せる */
  async function operate(api: Api, site: string): Promise<void> {
    await inContainer?.close();
    // 別のページがつなぎ直した直後は、口が替わり終わるまで、前の URL が残る
    await expect(async () => void (inContainer = await chromium.connectOverCDP(await api.container!.url))).toPass();
    const tab = await inContainer!.contexts()[0]!.newPage();
    await tab.goto(site);
    await tab.getByRole("button").click();
    await expect(tab.getByRole("button")).toHaveText("clicked");
  }
  /** `nd-browser close` と同じく、口の URL へ DELETE を送り、切れるのを待つ */
  async function finish(api: Api): Promise<void> {
    expect((await fetch((await api.container!.url).replace(/^ws:/, "http:"), { method: "DELETE" })).status).toBe(204);
    await expect.poll(() => api.connection["end_reason"]).toBe("finished");
    await api.container!.ended;
  }
  const opens = (api: Api) => sent(api, "browser_connections.open").length;
  const scopeWindows = () => context.pages().filter((one) => one.url().endsWith("/scope.html"));
  const resumes = (api: Api) => sent(api, "browser_connections.open").filter((item) => item["resume"] === true);

  test("カードからつなぎ、コンテナから開く・クリック・スクリーンショットを通し、帯の「切断」の 1 回で切ると、カードも帯もトーストも残らない", async ({ baseURL }) => {
    const [staging, other] = sites as [(typeof sites)[0], (typeof sites)[0]];
    const page = context.pages()[0]!;
    const api = apiOf(true, [staging.origin], relay, baseURL!);
    await openSession(page, api);
    await expect(card(page)).toContainText(PURPOSE);
    await compact(page);
    await expect(card(page).getByText(staging.origin)).toBeHidden();
    await card(page).getByText("詳細").click();
    await expect(card(page).getByText(staging.origin)).toBeVisible();
    await expect(card(page).getByText("AI がすべて操作できます")).toBeVisible();
    await sound(page, "browser-card");

    const opened = context.waitForEvent("page");
    await card(page).getByRole("button", { name: "接続", exact: true }).click();
    const scopeWindow = await opened;
    await expect(card(page)).toContainText("拡張機能のウィンドウ");
    await card(page).getByText("詳細").click();
    await compact(page);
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
    await tab.context().addCookies([{ name: "from-container", value: "1", url: other.origin }]);
    expect(await tab.context().cookies(other.origin)).toMatchObject([{ name: "from-container", value: "1" }]);
    await expect(bar(page)).toContainText("タブ 1");
    await sound(page, "browser-bar");

    // 頼んでいないサイトも、フロント自身も開ける
    await tab.goto(other.origin);
    await expect(tab).toHaveTitle("other.localhost");
    await tab.goto(baseURL!);
    await expect(tab).toHaveTitle(/nd-factory/i);
    // 中継には、開いた URL も中身も読める形で通らない
    expect(relay.frames.filter((frame) => frame.includes("staging") || frame.includes("clicked"))).toEqual([]);

    await bar(page).getByRole("button", { name: "切断" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(bar(page)).toHaveCount(0);
    await api.container!.ended;
    // ページは中継を切ってから API へ知らせるので、届くのを待つ
    await expect.poll(() => sent(api, "browser_connections.close")).toEqual([{ machine_id: MACHINE, session_id: SES, connection_id: CONNECTION, reason: "page" }]);
    await staysQuiet(page);

    // 本人が切ったセッションでは、AI がもう一度頼んでも自動ではつながず、カードを出す
    api.askAgain();
    await nextRead(page);
    await expect(card(page)).toContainText(ASKED);
    await nextRead(page);
    expect(opens(api)).toBe(1);
    await card(page).getByRole("button", { name: "接続", exact: true }).click();
    await expect(bar(page)).toContainText(staging.origin);
    expect(scopeWindows()).toEqual([]);

    // 本人がつなぎ直した後は、AI が使い終わっても、次の頼みに自動でつなぐ
    await finish(api);
    await expect(bar(page)).toHaveCount(0);
    api.askAgain();
    await nextRead(page);
    await expect(bar(page)).toContainText(staging.origin);
    expect(opens(api)).toBe(3);
  });

  test("接続専用のページを開いたままなら、AI が使い終わった後の次の頼みにも、何も押さずにつながる", async ({ baseURL }) => {
    const site = sites[0]!.origin;
    const page = context.pages()[0]!;
    const api = apiOf(true, [site], relay, baseURL!);
    await openBrowserPage(page, api, signIn);
    const opened = context.waitForEvent("page");
    await page.getByRole("button", { name: "接続", exact: true }).click();
    await pressScope(await opened, "allow");
    await expect(status(page)).toHaveText("AI が Chrome を操作できます");
    await operate(api, site);
    await finish(api);
    await expect(status(page)).toHaveText("Chrome から切断しました");

    api.askAgain();
    await nextRead(page);
    await expect(status(page)).toHaveText("AI が Chrome を操作できます");
    await operate(api, site);
    expect(scopeWindows()).toEqual([]);
    expect(await Promise.all(signatures)).toEqual([true, true]);
  });

  test("1 回許した後は、同じセッションを 2 つのページで開いていても、次の頼みに 1 つのページだけが何も押さずにつなぐ", async ({ baseURL }) => {
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    await openSession(page, api);
    await connect(page);
    await finish(api);
    const other = await context.newPage();
    await openSession(other, api, openSignedIn);

    api.askAgain();
    await Promise.all([nextRead(page), nextRead(other)]);
    await expect.poll(() => opens(api)).toBe(2);
    for (let i = 0; i < 2; i += 1) await Promise.all([nextRead(page), nextRead(other)]);
    const texts = await Promise.all([page, other].map((one) => bar(one).locator("p").textContent()));
    expect(texts.sort()).toEqual([expect.stringContaining("AI が Chrome を操作できます"), "別のページで Chrome に接続しています"]);
    for (const one of [page, other]) await expect(card(one)).toHaveCount(0);
    await operate(api, sites[0]!.origin);
    expect(opens(api)).toBe(2);
  });

  test("nd ランタイムが更新で起き直しても、何も押さずにつなぎ直り、AI が操作を続けられる", async ({ baseURL }) => {
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    await openSession(page, api);
    await connect(page);
    await operate(api, sites[0]!.origin);
    const before = await api.container!.url;
    await relay.restartRuntime();
    await expect(async () => {
      await page.clock.fastForward(1_000);
      expect(await toast(page).count()).toBe(0);
      expect(opens(api)).toBe(3);
    }).toPass();
    await expect(bar(page)).toContainText("AI が Chrome を操作できます");
    await expect.poll(async () => (await api.container!.url) !== before).toBe(true);
    await operate(api, sites[0]!.origin);
    expect(await toast(page).count()).toBe(0);
    expect(scopeWindows()).toEqual([]);
  });

  test("接続専用のページからつなぎ、会話を開いたまま操作でき、「切断」と会話の帯で切れて、「再接続」で続きから操作できる", async ({ baseURL }) => {
    test.slow();
    const site = sites[0]!.origin;
    const page = context.pages()[0]!;
    const api = apiOf(true, [site], relay, baseURL!);
    const talk = await context.newPage();
    await openSession(talk, api);
    await page.bringToFront();
    await openBrowserPage(page, api, openSignedIn);
    await sound(page, "browser-page");
    const button = (name: string) => page.getByRole("button", { name, exact: true });

    const opened = context.waitForEvent("page");
    await button("接続").click();
    await pressScope(await opened, "allow");
    await expect(status(page)).toHaveText("AI が Chrome を操作できます");
    await operate(api, site);
    await sound(page, "browser-page");
    await page.bringToFront();
    await button("切断").click();
    await expect(status(page)).toHaveText("Chrome から切断しました");
    await api.container!.ended;
    await inContainer!.close();

    // 前に許した範囲なので、窓は出ない
    await button("再接続").click();
    await expect(status(page)).toHaveText("AI が Chrome を操作できます");
    await operate(api, site);

    await talk.bringToFront();
    await expect(bar(talk)).toContainText("別のページで Chrome に接続しています", { timeout: NEXT_READ });
    // 本物の API は、終わらせた接続の自動のつなぎ直しを断る
    api.refusal = "browser_connection_closed";
    await bar(talk).getByRole("button", { name: "切断" }).click();
    // nd ランタイムはつなぎ直しを 2 分待つので、終わるのは待たず、API で切れたことを見る
    await expect.poll(() => api.connection["state"]).toBe("closed");
    await expect(bar(talk)).toHaveCount(0);
    await page.bringToFront();
    await expect(status(page)).toHaveText("Chrome から切断しました", { timeout: NEXT_READ });
    await expect(button("再接続")).toBeEnabled();
  });

  for (const opened of ["接続専用のページ", "会話でないページ"] as const) {
    test(`スマートフォンの会話から、${opened}だけを開いている別の PC の Chrome を選んでつなぎ、AI が操作でき、スマートフォンから切れる`, async ({ baseURL, browser, locale }) => {
      test.slow();
      const site = sites[0]!.origin;
      const pc = context.pages()[0]!;
      const api = apiOf(true, [site], relay, baseURL!);
      // PC で一度許し、その後に本人が切る。次の頼みには、選ばれるまで自動ではつながない
      await openBrowserPage(pc, api, signIn);
      const scope = context.waitForEvent("page");
      await pc.getByRole("button", { name: "接続", exact: true }).click();
      await pressScope(await scope, "allow");
      await expect(status(pc)).toHaveText("AI が Chrome を操作できます");
      await api.container!.url;
      await pc.getByRole("button", { name: "切断", exact: true }).click();
      await expect(status(pc)).toHaveText("Chrome から切断しました");
      await api.container!.ended;
      if (opened === "会話でないページ") {
        await stubNetwork(pc, { loginReady: true, finishLogin: true, samples: true });
        await serveLocal(pc, api.world);
        await pc.goto("/approvals");
        await expect(pc.getByRole("main")).toBeVisible({ timeout: 15_000 });
      }
      api.browsers.push({ ...api.browsers[0]!, local_browser_id: "lbr_01935b4e-7c2a-7d10-8f3e-00000000f802", public_key: `B${"2".repeat(86)}`, name: "家の Chrome", presence: "closed" });
      api.browsers[0]!["name"] = "職場の Chrome";
      api.askAgain();

      const phone = await browser.newContext({ baseURL: baseURL!, viewport: { width: 390, height: 844 }, locale: locale! });
      try {
        await phone.clock.install();
        const talk = await phone.newPage();
        await openSession(talk, api);
        await expect(card(talk)).toContainText(ASKED);
        const before = opens(api);
        await card(talk).getByRole("button", { name: "別の PC の Chrome" }).click();
        const choices = talk.locator('[data-part="browser-choices"]');
        await expect(choices.getByRole("button", { name: "「家の Chrome」で接続" })).toBeDisabled();
        await expect(choices).toContainText("nd-factory を開いていません");
        const choice = choices.getByRole("button", { name: "「職場の Chrome」で接続" });
        await expect(async () => {
          await pc.clock.fastForward(15_000);
          await nextRead(talk);
          await expect(choice).toBeEnabled({ timeout: 1_000 });
        }).toPass();
        await sound(talk, "browser-card");
        expect(opens(api)).toBe(before);

        await choice.click();
        await expect(choices.getByRole("status")).toHaveText("「職場の Chrome」に接続しています");
        await expect(async () => {
          await pc.clock.fastForward(15_000);
          expect(opens(api)).toBe(before + 1);
        }).toPass();
        await operate(api, site);
        await nextRead(talk);
        await expect(card(talk)).toHaveCount(0);
        await expect(bar(talk)).toContainText("別のページで Chrome に接続しています");
        expect(await Promise.all(signatures)).toEqual([true, true]);
        expect(scopeWindows()).toEqual([]);

        api.refusal = "browser_connection_closed";
        await bar(talk).getByRole("button", { name: "切断" }).click();
        await expect.poll(() => api.connection["end_reason"]).toBe("page");
      } finally {
        await phone.close();
      }
    });
  }

  test("フィーチャートグル local_browser が Off なら、登録した Chrome で開いても、選べることを知らせない", async ({ baseURL }) => {
    const page = context.pages()[0]!;
    const api = apiOf(false, [], relay, baseURL!);
    api.browsers.push({ local_browser_id: "lbr_01935b4e-7c2a-7d10-8f3e-00000000f801", public_key: `B${"1".repeat(86)}` });
    await openSession(page, api);
    await expect.poll(() => sent(api, "feature_flags.get").length).toBeGreaterThan(0);
    for (let i = 0; i < 3; i += 1) await page.clock.fastForward(15_000);
    await expect.poll(() => sent(api, "local_messages.list").length).toBeGreaterThan(1);
    expect(api.world.calls.filter(({ name }) => /^(browser_connections|local_browsers)\./.test(name))).toEqual([]);
  });

  test("AI が nd-browser close を打つと、切れて、カードも帯もトーストも残らない", async ({ baseURL }) => {
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    await openSession(page, api);
    await connect(page);
    await finish(api);
    await expect.poll(() => sent(api, "browser_connections.close")).toEqual([expect.objectContaining({ reason: "finished" })]);
    await staysQuiet(page);
  });

  test("途中で切れるとトーストが 1 回出て、「×」で消え、読み直しても後から別の端末で開いても出ず、AI の新しい頼みには自動でつながる", async ({ baseURL, browser }) => {
    // 5 秒ごとの読み直しを何度も待つ
    test.slow();
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    // 現れる途中の薄い色を測らない
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openSession(page, api);
    await connect(page);
    await api.container!.url;
    await lose(page, api);
    await expect(toast(page).locator("strong")).toHaveText(LOST);
    await expect(toast(page)).toHaveCount(1);
    await expect(toast(page)).not.toContainText(sites[0]!.origin);
    await expect(toast(page).getByRole("button", { name: "再接続" })).toBeVisible();
    await expect(card(page)).toHaveCount(0);
    await expect(bar(page)).toHaveCount(0);
    await sound(page, "toasts");
    await toast(page).getByRole("button", { name: "閉じる" }).click();
    await expect(toast(page)).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await staysQuiet(page);

    const device = await browser.newContext({ baseURL: baseURL! });
    try {
      await device.clock.install();
      const other = await device.newPage();
      await openSession(other, api);
      await staysQuiet(other);
    } finally {
      await device.close();
    }
    await page.reload();
    await staysQuiet(page);

    api.askAgain();
    await nextRead(page);
    await expect(bar(page)).toContainText("AI が Chrome を操作できます");
  });

  for (const side of ["front", "runtime"] as const) {
    test(`中継の ${side} の側が切れても、何も押さずにつなぎ直り、AI は同じ URL の接続のまま操作を続け、フロントには何も出ない`, async ({ baseURL }) => {
      const page = context.pages()[0]!;
      const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
      await openSession(page, api);
      await connect(page);
      inContainer = await chromium.connectOverCDP(await api.container!.url);
      const tab = await inContainer.contexts()[0]!.newPage();
      await tab.goto(sites[0]!.origin);
      await tab.evaluate(() => void Object.assign(window, { presses: 0, onclick: () => void ((window as unknown as { presses: number }).presses += 1) }));
      const pages = context.pages().length;
      const before = sites[0]!.hits.length;

      for (let round = 1; round <= 2; round += 1) {
        relay.cut(side);
        await expect.poll(() => api.connection["state"]).toBe("closed");
        // 途切れている間の命令は、断られずに待つ
        const clicking = tab.getByRole("button").click();
        await expect(async () => {
          await page.clock.fastForward(1_000);
          expect(resumes(api)).toHaveLength(round);
        }).toPass();
        await clicking;
        expect(await tab.evaluate(() => (window as unknown as { presses: number }).presses)).toBe(round);
        await expect(bar(page)).toContainText("AI が Chrome を操作できます");
        expect(await toast(page).count()).toBe(0);
        await expect(card(page)).toHaveCount(0);
      }
      // 切れたとみなす 2 分を過ぎても、出ない
      await page.clock.fastForward(130_000);
      await nextRead(page);
      expect(await toast(page).count()).toBe(0);
      await tab.goto(`${sites[0]!.origin}/next`);
      expect(sites[0]!.hits.slice(before)).toEqual(["/next"]);
      expect(await Promise.all(signatures)).toEqual([true, true, true]);
      expect(context.pages()).toHaveLength(pages);
    });
  }

  test("2 分のうちに戻らなければ、切れたことのトーストを 1 回だけ出し、その後に戻れば自動でつなぎ直る", async ({ baseURL }) => {
    test.slow();
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    await openSession(page, api);
    await connect(page);
    await api.container!.url;
    // 間を空ければ通り得る断り方なので、時間まで試し続ける
    api.refusal = "containers_unavailable";
    relay.cut();
    await expect.poll(() => api.connection["state"]).toBe("closed");
    await expect(async () => {
      await page.clock.fastForward(1_000);
      expect(resumes(api).length).toBeGreaterThan(0);
    }).toPass();
    await page.clock.fastForward(60_000);
    expect(await toast(page).count()).toBe(0);
    await expect(bar(page)).toBeVisible();
    await page.clock.fastForward(60_000);
    await expect(toast(page)).toHaveCount(1);
    await expect(toast(page)).toContainText(LOST);
    await expect(bar(page)).toHaveCount(0);
    await toast(page).getByRole("button", { name: "閉じる" }).click();
    await staysQuiet(page);
    api.refusal = null;
    await expect(async () => {
      await nextRead(page);
      await expect(bar(page)).toBeVisible({ timeout: 1_000 });
    }).toPass();
  });

  test("途中で切れたことのトーストは自動で消え、その後も AI の新しい頼みには自動でつながる", async ({ baseURL }) => {
    test.slow();
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    await openSession(page, api);
    await connect(page);
    await api.container!.url;
    await lose(page, api);
    await expect(toast(page)).toContainText(LOST);
    // 触れている間は消えないので、ポインターを離す
    await page.mouse.move(0, 0);
    await expect(toast(page)).toHaveCount(0, { timeout: 15_000 });
    await staysQuiet(page);
    api.askAgain();
    await nextRead(page);
    await expect(bar(page)).toContainText("AI が Chrome を操作できます");
  });

  test("途中で切れたことのトーストの「再接続」でつなげる", async ({ baseURL }) => {
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    await openSession(page, api);
    await connect(page);
    await api.container!.url;
    await lose(page, api);
    // 前に許した範囲なので、窓は出ない
    await toast(page).getByRole("button", { name: "再接続" }).click();
    await expect(bar(page)).toContainText("AI が Chrome を操作できます");
    await expect(toast(page)).toHaveCount(0);
    expect(await Promise.all(signatures)).toEqual([true, true]);
    expect(sent(api, "local_browsers.create")).toHaveLength(1);
    expect(context.pages().filter((one) => one.url().endsWith("/scope.html"))).toEqual([]);
  });

  test("ほかの会話へ移っても続き、読み直すと、何も押さずにつなぎ直る", async ({ baseURL }) => {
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
    await expect(async () => {
      await nextRead(page);
      await expect(bar(page)).toContainText("AI が Chrome を操作できます", { timeout: 1_000 });
    }).toPass();
    expect([await toast(page).count(), await card(page).count(), scopeWindows().length]).toEqual([0, 0, 0]);
    expect(resumes(api)).toHaveLength(1);
    await operate(api, sites[0]!.origin);
  });

  test("途切れている間に押した「切断」は、API に届かなくても、読み直した後も別のページでもつなぎ直さず、通信が戻ると理由が残り、次の頼みにはカードが出る", async ({ baseURL }) => {
    test.slow();
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    await openSession(page, api);
    await connect(page);
    await api.container!.url;
    api.refusal = "containers_unavailable";
    api.isCloseDown = true;
    relay.cut();
    await expect.poll(() => api.connection["state"]).toBe("closed");
    await bar(page).getByRole("button", { name: "切断" }).click();
    await expect(bar(page)).toHaveCount(0);
    // つなぎ直しは通るように戻す。止めるのは、端末に残した「切断」だけになる
    api.refusal = null;
    const opened = opens(api);
    await page.reload();
    await staysQuiet(page);
    const other = await context.newPage();
    await openSession(other, api, openSignedIn);
    await staysQuiet(other);
    expect(api.connection["end_reason"]).toBe("lost");

    api.isCloseDown = false;
    await expect(async () => {
      await other.clock.fastForward(15_000);
      expect(api.connection["end_reason"]).toBe("page");
    }).toPass();
    api.askAgain();
    await nextRead(other);
    await expect(card(other)).toBeVisible();
    expect(opens(api)).toBe(opened);
    await card(other).getByRole("button", { name: "接続", exact: true }).click();
    await expect(bar(other)).toContainText("AI が Chrome を操作できます");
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

    // 本物の API は、終わらせた接続の自動のつなぎ直しを断る
    api.refusal = "browser_connection_closed";
    await bar(other).getByRole("button", { name: "切断" }).click();
    await expect.poll(() => api.connection["state"]).toBe("closed");
    await staysQuiet(other);
    expect(sent(api, "browser_connections.close")).toEqual([{ machine_id: MACHINE, session_id: SES, connection_id: CONNECTION, reason: "page" }]);
    await page.bringToFront();
    await staysQuiet(page);
  });

  test("Chrome をつないでいる間も切った後も、本人は、つないでいないタブとほかのブラウザーで、「承認」を 1 回押すだけで承認できる", async ({ page: plain, baseURL }) => {
    // 3 つのページを開き、拡張機能も束ね直すので、負荷のある機械では既定の 30 秒に近づく
    test.slow();
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    const sampleOf = (name: string) => (JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/approvals.${name}.json`, import.meta.url), "utf8")) as { normal: { item: Row; items: Row[] }[] }).normal;
    // マージとリリースの承認。切った後は、まだ答えていない方に答える
    const approvals = sampleOf("get").map(({ item }) => item).slice(2, 4);
    const [merge, release] = approvals.map((row) => String(row["approval_id"])) as [string, string];
    Object.assign(api.world.replies, {
      "approvals.list": listOf(sampleOf("list")[0]!.items.filter((row) => [merge, release].includes(String(row["approval_id"])))),
      "approvals.get": ({ approval_id }: Row) => ({ ok: true, item: approvals.find((row) => row["approval_id"] === approval_id) }),
      "approvals.answer": ({ approval_id }: Row) => ({ ok: true, item: { approval_id } }),
    });
    const urlOf = (id: string) => `/approvals?item=approval%3A${id}`;
    const approve = (tab: Page) => tab.locator("main").getByRole("button", { name: "承認", exact: true });
    const answered = () => sent(api, "approvals.answer").length;

    await openSession(page, api);
    const mine = await context.newPage();
    await openSession(mine, api, openSignedIn);
    await openSession(plain, api);
    await page.bringToFront();
    await connect(page);
    await operate(api, sites[0]!.origin);
    for (const [index, tab] of [mine, plain].entries()) {
      await tab.bringToFront();
      await tab.goto(urlOf(merge));
      const windows = context.pages().length;
      await approve(tab).click();
      await expect.poll(answered).toBe(index + 1);
      // 確かめの窓も、登録も、注意の文も挟まない
      await expect(tab.getByRole("dialog")).toHaveCount(0);
      await expect(tab.getByRole("alertdialog")).toHaveCount(0);
      expect(context.pages()).toHaveLength(windows);
    }

    await page.bringToFront();
    await bar(page).getByRole("button", { name: "切断" }).click();
    await expect.poll(() => api.connection["state"]).toBe("closed");
    await mine.bringToFront();
    await mine.goto(urlOf(release));
    await approve(mine).click();
    await expect.poll(answered).toBe(3);
    expect(sent(api, "approvals.answer").map(({ approval_id, answer }) => [approval_id, answer])).toEqual([merge, merge, release].map((id) => [id, "approved"]));
  });

  test("拡張機能と話せないページは、つながっている間はインストールの手順を出さず、つないだページを閉じると「再接続」の無いトーストを出す", async ({ page: plain, baseURL }) => {
    // 5 秒ごとの読み直しを何度も待つ
    test.slow();
    const page = context.pages()[0]!;
    const api = apiOf(true, [sites[0]!.origin], relay, baseURL!);
    await plain.clock.install();
    await openSession(plain, api);
    const guide = plain.locator('[data-part="install-guide"]');
    await expect(card(plain)).toBeVisible();
    await expect(guide).toHaveCount(0);
    await openSession(page, api);
    await connect(page);
    await api.container!.url;
    await expect(bar(plain)).toContainText("別のページで Chrome に接続しています", { timeout: NEXT_READ });
    await expect(guide).toHaveCount(0);
    await expect(card(plain)).toHaveCount(0);

    // 続けて 2 回つながっていると読めた会話だけが、切れたことを出す
    for (let i = 0; i < 2; i += 1) await nextRead(plain);
    // ここからは時計を進めた分だけ読み直す。本物の時間で読み直しが増えたり、出たトーストが確かめる前に消えたりしない
    await plain.clock.pauseAt((await plain.evaluate(() => Date.now())) + READ_EVERY);

    // 最後のページを閉じると Chromium ごと終わるので、空のページを残す
    await context.newPage();
    await page.close();
    await expect.poll(() => api.connection["state"]).toBe("closed");
    // つないだページがつなぎ直すのを待つ 2 分は、出さない
    for (let i = 0; i < 24; i += 1) await nextRead(plain);
    expect(await toast(plain).count()).toBe(0);
    // 描く前に次の読み直しが始まった回は、ページが結果を捨てて数えない。回数を決めずに、出るまで進める
    for (let i = 0; i < 24 && (await toast(plain).count()) === 0; i += 1) await nextRead(plain);
    await expect(toast(plain)).toContainText(LOST);
    await expect(toast(plain).getByRole("button")).toHaveCount(1);
    await expect(guide).toHaveCount(0);
    await expect(bar(plain)).toHaveCount(0);
    await expect(card(plain)).toHaveCount(0);
  });

  test("操作が続いている間は、新しい版への切り替えで読み直さず、操作が止まると切り替わって、何も押さずにつなぎ直り、AI が操作を続けられる", async ({ viewport, locale }) => {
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
    await expect(async () => {
      await nextRead(page);
      await expect(bar(page)).toContainText("AI が Chrome を操作できます", { timeout: 1_000 });
    }).toPass();
    // 切り替えの読み直しで切れたことは、出さない
    expect(await toast(page).count()).toBe(0);
    await operate(api, sites[0]!.origin);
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
    await expect.poll(() => sent(api, "browser_connections.close")).toEqual([expect.objectContaining({ reason: "refused" })]);
    await staysQuiet(page);
    await api.container!.ended;
    expect(api.container!.hasUrl()).toBe(false);
  });
});

test("接続専用のページは、サインインの後に同じページへ戻り、会話の中身も枠の一覧も読まない", async ({ page, baseURL }) => {
  const api = apiOf(true, ["https://staging.example.com"], null, baseURL!);
  await openBrowserPage(page, api, signIn);
  expect(new URL(page.url()).pathname).toBe(PAGE);
  await expect(page.locator('[data-part="install-guide"]')).toBeVisible();
  await sound(page, "browser-page");
  await expect.poll(() => sent(api, "browser_connections.list").length, { timeout: 2 * NEXT_READ }).toBeGreaterThan(1);
  expect([...new Set(api.world.calls.map(({ name }) => name))].sort()).toEqual(["browser_connections.get_session", "browser_connections.list"]);
});

test("インストールしたアプリの窓のカードの「ブラウザーで開く」は、会話を残したまま、専用のページをブラウザーのタブで開く", async ({ baseURL, locale, viewport }) => {
  test.skip(viewport?.width !== 1280, "アプリの窓は PC だけにある");
  const context = await chromium.launchPersistentContext(newFolder(), { channel: "chromium", baseURL: baseURL!, locale: locale!, serviceWorkers: "block", args: ["--enable-devtools-pwa-handler"] });
  try {
    const first = context.pages()[0]!;
    const api = apiOf(true, ["https://staging.example.com"], null, baseURL!);
    // アプリの窓は CDP が開くので、開く前にすべてのページを差し替えておく
    await stubNetwork(context as unknown as Page, { loginReady: true, finishLogin: true, samples: true });
    await serveLocal(context as unknown as Page, api.world);
    await signIn(first, SESSION);
    await expect(card(first).getByRole("button", { name: "接続の準備" })).toBeVisible({ timeout: 15_000 });
    const manifestId = `${baseURL!}/`;
    const cdp = await context.newCDPSession(first);
    await cdp.send("PWA.install", { manifestId, installUrlOrBundleUrl: manifestId });
    await cdp.send("PWA.changeAppUserSettings", { manifestId, linkCapturing: true, displayMode: "standalone" });
    const launched = context.waitForEvent("page");
    await cdp.send("PWA.launch", { manifestId, url: `${baseURL!}${SESSION}` });
    const app = await launched;
    const standalone = (page: Page) => page.evaluate(() => matchMedia("(display-mode: standalone)").matches);
    const open = card(app).getByRole("button", { name: "ブラウザーで開く" });
    await expect(open).toBeVisible({ timeout: 15_000 });
    expect(await standalone(app)).toBe(true);
    await expect(card(app).getByRole("button", { name: "リンクをコピー" })).toBeVisible();
    await expect(card(app).getByRole("button", { name: "接続", exact: true })).toHaveCount(0);

    const opened = context.waitForEvent("page");
    await open.click();
    const page = await opened;
    await expect(page.locator('[data-part="browser-page"]')).toContainText(NAME, { timeout: 15_000 });
    expect(new URL(page.url()).pathname).toBe(PAGE);
    expect(await standalone(page)).toBe(false);
    expect(new URL(app.url()).pathname).toBe(SESSION);
  } finally {
    await context.close();
  }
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

test("開発者モードの接続では、カードと帯に「開発者モード」と出し、切った後に、取り出された token への備えを閉じるまで出す", async ({ page, baseURL }) => {
  const api = apiOf(true, ["https://staging.example.com"], null, baseURL!);
  api.connection["developer_mode"] = true;
  await page.clock.install();
  await openSession(page, api);
  await expect(card(page)).toContainText("開発者モード");
  await compact(page);
  // 別のページでつないだ
  Object.assign(api.connection, { state: "open", challenge: "d".repeat(43) });
  await nextRead(page);
  await expect(bar(page)).toContainText("開発者モード");
  await sound(page, "browser-bar");
  await bar(page).getByRole("button", { name: "切断" }).click();
  await expect(toast(page)).toContainText("疑わしいときは、サインアウトしてください");
  await expect(toast(page)).toHaveAttribute("data-style", "action");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await toast(page).locator('[data-part="toast-close"]').click();
  await expect(toast(page)).toHaveCount(0);
});

test("開発者モードの接続専用のページは、印を出し、切れた後に、取り出された token への備えを出す", async ({ page, baseURL }) => {
  const api = apiOf(true, ["https://staging.example.com"], null, baseURL!);
  api.connection["developer_mode"] = true;
  await page.clock.install();
  await openBrowserPage(page, api, signIn);
  await expect(status(page)).toContainText("開発者モード");
  Object.assign(api.connection, { state: "closed", end_reason: "finished" });
  await nextRead(page);
  await expect(page.locator('[data-part="developer-ended"]')).toContainText("疑わしいときは、サインアウトしてください");
  await sound(page, "browser-page");
});

test("フォルダーに書けないブラウザーでは、カードの案内から取得した zip を Chromium に読み込み、アイコンから許可すると、登録まで済んで「接続」が出る", async ({ page, baseURL, viewport, locale }) => {
  const origins = ["https://staging.example.com"];
  await withoutFolderPicker(page);
  await openSession(page, apiOf(true, origins, null, baseURL!));
  await card(page).getByRole("button", { name: "接続の準備" }).click();
  const extension = await downloadExtension(card(page).locator('[data-part="install-guide"]'));
  const { context, allow } = await openDownloadedChrome(extension, { baseURL, viewport, locale });
  try {
    const opened = context.pages()[0]!;
    const api = apiOf(true, origins, null, baseURL!);
    await openSession(opened, api);
    await expect(card(opened).getByRole("button", { name: "接続の準備" })).toBeVisible();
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
  test(`拡張機能が無ければ、「接続」の代わりに「接続の準備」を出し、押すと手順が開き、崩れない（${colorScheme}）`, async ({ page, baseURL }) => {
    await page.emulateMedia({ colorScheme });
    await page.clock.install();
    const api = apiOf(true, ["https://staging.example.com", "https://a-very-long-host-name.for-the-narrow-screen.staging.example.com"], null, baseURL!);
    api.connection["purpose"] = PURPOSE.repeat(12);
    await openSession(page, api);
    const guide = card(page).locator('[data-part="install-guide"]');
    await expect(card(page)).toBeVisible();
    await expect(guide).toHaveCount(0);
    await compact(page);
    await card(page).getByRole("button", { name: "接続の準備" }).click();
    await card(page).getByText("詳細").click();
    await expect(guide).toContainText("拡張機能「nd-factory Chrome 接続」のアイコン");
    await expect(guide).not.toContainText(/\bgit\b|Node\.js|\bnpm\b|ターミナル|リポジトリ/i);
    await expect(card(page).getByRole("button", { name: "接続", exact: true })).toHaveCount(0);
    await sound(page, "browser-card");
    await card(page).getByRole("button", { name: "接続しない" }).click();
    await staysQuiet(page);
    expect(sent(api, "browser_connections.close")).toEqual([{ machine_id: MACHINE, session_id: SES, connection_id: CONNECTION, reason: "refused" }]);
  });
}
