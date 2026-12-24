import { extensionAnswer } from "@nd-factory/contracts/browser-extension";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { showOperating } from "../src/badge.ts";
import { openChrome, pressIcon } from "./support/extension.ts";

// 鍵の組・公開鍵のやり取り・アイコンの印を、本物の Chromium で確かめる（docs/nd-factory/local-browser.md の T12-6）

const ADDED = "https://nd.example.com";
const ADDED_TOO = "http://localhost:5173";
const NOT_ADDED = "https://nd.example.com:8443";
const PATTERNS = [`${ADDED}:443/*`, `${ADDED_TOO}/*`];

let context: BrowserContext;
let id: string;

test.beforeEach(async () => {
  ({ context, id } = await openChrome(PATTERNS));
  await context.route(/^https?:/, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>page</title>" }));
});

test.afterEach(() => context.close());

const worker = () => context.serviceWorkers()[0]!;

/** ページを開き、ページに届いた拡張機能の答えを集め始める */
async function open(url: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url);
  await page.evaluate(() => {
    const answers: unknown[] = [];
    Object.assign(window, { answers });
    window.addEventListener("message", ({ data }) => data?.type === "nd-extension:public-key" && answers.push(data));
  });
  return page;
}
const answers = (page: Page) => page.evaluate(() => (window as unknown as { answers: unknown[] }).answers);
const ask = (page: Page) => page.evaluate(() => window.postMessage({ type: "nd-extension:public-key-request" }, location.origin));

async function add(page: Page): Promise<void> {
  // アイコンの窓は、前に出ているタブのオリジンを足す
  await page.bringToFront();
  const popup = await pressIcon(context, id, page);
  await expect.poll(() => popup.run(`document.querySelector("#use").disabled`)).toBe(false);
  await popup.run(`document.querySelector("#use").click()`);
  await expect(page.locator("html[data-nd-browser-extension]")).toHaveCount(1);
}

test("入れたときに、秘密鍵を取り出せない P-256 の鍵の組ができる", async () => {
  // ページから求める前に、置いた鍵の組を読む
  const read = () =>
    worker().evaluate(async () => {
      const done = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => Object.assign(request, { onsuccess: () => resolve(request.result), onerror: () => reject(request.error!) }));
      if (!(await indexedDB.databases()).some(({ name }) => name === "nd-browser-extension")) return [];
      const db = await done(indexedDB.open("nd-browser-extension"));
      const pairs = (await done(db.transaction("keys").objectStore("keys").getAll())) as CryptoKeyPair[];
      db.close();
      return Promise.all(
        pairs.map(async ({ privateKey }) => ({ curve: (privateKey.algorithm as EcKeyAlgorithm).namedCurve, exported: await crypto.subtle.exportKey("jwk", privateKey).then(() => true, () => false) })),
      );
    });
  await expect.poll(read).toEqual([{ curve: "P-256", exported: false }]);
});

test("足したオリジンのページだけが公開鍵を受け取り、足していないオリジンのページと、許可を外したページには渡さない", async () => {
  const [page, other, notAdded] = [await open(ADDED), await open(ADDED_TOO), await open(NOT_ADDED)];
  await add(page);
  await add(other);

  await ask(notAdded);
  await ask(page);
  await expect.poll(() => answers(page)).toHaveLength(1);
  const [answer] = await answers(page);
  expect(extensionAnswer.safeParse(answer).success).toBe(true);
  expect(await answers(notAdded)).toEqual([]);

  // 開いたままのページにはスクリプトが残る。後から求めた `other` に答えが届くまで待ってから見る
  await worker().evaluate((origin) => chrome.permissions.remove({ origins: [origin] }), PATTERNS[0]!);
  await ask(page);
  await ask(other);
  await expect.poll(() => answers(other)).toEqual([answer]);
  expect(await answers(page)).toHaveLength(1);
});

test("アイコンの印を、操作するタブにだけ出し、消せる", async () => {
  const [page, other] = [await open(ADDED), await open(NOT_ADDED)];
  const tabIdOf = async (target: Page) => {
    await target.bringToFront();
    return worker().evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]!.id!);
  };
  const [tabId, otherId] = [await tabIdOf(page), await tabIdOf(other)];
  expect(tabId).not.toBe(otherId);
  const shown = (tab: number) => worker().evaluate(async (on) => [await chrome.action.getBadgeText({ tabId: on }), await chrome.action.getTitle({ tabId: on })], tab);
  const show = (operating: boolean) => worker().evaluate(`(${showOperating.toString()})(${tabId}, ${operating})`);

  await show(true);
  expect(await shown(tabId)).toEqual(["AI", "AI がこのタブを操作できます"]);
  expect(await shown(otherId)).toEqual(["", "nd-factory Chrome 接続"]);
  await show(false);
  expect(await shown(tabId)).toEqual(["", "nd-factory Chrome 接続"]);

  await show(true);
  await page.goto(ADDED_TOO);
  await expect.poll(() => shown(tabId)).toEqual(["", "nd-factory Chrome 接続"]);
});
