import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { openChrome, pressIcon, type Popup } from "./support/extension.ts";

// オリジンを足すことと、足したオリジンにだけスクリプトを差し込むこと（docs/nd-factory/local-browser.md の T12-6）

type Origin = { allowed: string; pattern: string; other: string };
/** 前に許したことにするオリジン（Chrome に渡す pattern）と、許していないオリジン。違うのはポートだけ */
const ORIGINS: [Origin, ...Origin[]] = [
  { allowed: "https://nd.example.com", pattern: "https://nd.example.com:443/*", other: "https://nd.example.com:8443" },
  { allowed: "http://localhost:5173", pattern: "http://localhost:5173/*", other: "http://localhost:5174" },
];

let context: BrowserContext;
let id: string;

test.beforeEach(async () => {
  ({ context, id } = await openChrome(ORIGINS.map(({ pattern }) => pattern)));
  await context.route(/^https?:/, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>page</title>" }));
});

test.afterEach(() => context.close());

const mark = (page: Page) => page.locator("html[data-nd-browser-extension]");
const state = (popup: Popup) => popup.run(`document.querySelector("#state").textContent`);
const canUse = (popup: Popup) => popup.run(`(({ hidden, disabled }) => !hidden && !disabled)(document.querySelector("#use"))`);
const pressUse = (popup: Popup) => popup.run(`document.querySelector("#use").click()`);

async function open(url: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url);
  return page;
}

for (const { allowed, other } of ORIGINS) {
  test(`${allowed} で「この nd-factory を使う」を押すと、開いているページと次に開くページに差し込み、ほかのオリジンには差し込まない`, async () => {
    const otherPage = await open(other);
    const page = await open(allowed);
    await expect(mark(page)).toHaveCount(0);

    const popup = await pressIcon(context, id, page);
    await expect.poll(() => canUse(popup)).toBe(true);
    await pressUse(popup);
    await expect.poll(() => state(popup)).toBe("この nd-factory は追加済みです。");
    expect(await canUse(popup)).toBe(false);
    await expect(mark(page)).toHaveCount(1);

    await page.reload();
    await expect(mark(page)).toHaveCount(1);
    await expect(mark(otherPage)).toHaveCount(0);
    await otherPage.reload();
    await expect(mark(otherPage)).toHaveCount(0);
  });
}

test("Chrome の設定で許可を外すと、次に開くページから差し込まない", async () => {
  const [{ allowed, pattern }] = ORIGINS;
  const page = await open(allowed);
  const popup = await pressIcon(context, id, page);
  await expect.poll(() => canUse(popup)).toBe(true);
  await pressUse(popup);
  await expect(mark(page)).toHaveCount(1);
  await context.serviceWorkers()[0]!.evaluate((origin) => chrome.permissions.remove({ origins: [origin] }), pattern);
  await page.reload();
  await expect(mark(page)).toHaveCount(0);
});

test("Chrome の許可の窓で許すまでは、押しても差し込まない", async () => {
  const page = await open("https://other.example.com");
  const popup = await pressIcon(context, id, page);
  await expect.poll(() => canUse(popup)).toBe(true);
  await pressUse(popup);
  // 許可の窓が開くと、アイコンの窓は閉じる
  await popup.closed;
  await page.reload();
  await expect(mark(page)).toHaveCount(0);
});

test("https:// でも localhost でもないページでは、押せない", async () => {
  const page = await open("http://127.0.0.1:5173");
  const popup = await pressIcon(context, id, page);
  await expect.poll(() => state(popup)).toContain("https:// か localhost");
  expect(await canUse(popup)).toBe(false);
});
