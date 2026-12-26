import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addOrigin, DIST, openChrome } from "./support/extension.ts";
import { Front } from "./support/front.ts";
import { serveSite, type Site } from "./support/sites.ts";

// フォルダーのファイルが新しくなった後に、拡張機能が自分を読み込み直すことを、本物の Chromium で確かめる
// （docs/nd-factory/detail/browser-extension.md の「フォルダーに書いて更新する」）

const [OLD, NEW] = ["2020.101.1.1", "2020.101.1.2"];

let folder: string;
let context: BrowserContext;
let front: Site;
let staging: Site;
let page: Page;

const setVersion = (version: string) => {
  const path = join(folder, "manifest.json");
  writeFileSync(path, JSON.stringify({ ...(JSON.parse(readFileSync(path, "utf8")) as object), version }));
};
const mark = () => page.locator("html").getAttribute("data-nd-browser-extension");

test.beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "nd-extension-"));
  cpSync(DIST, folder, { recursive: true });
  setVersion(OLD);
  [front, staging] = await Promise.all([serveSite("localhost", true), serveSite("staging.localhost")]);
  let id: string;
  ({ context, id } = await openChrome([`${front.origin}/*`], { extension: folder }));
  page = await context.newPage();
  await page.goto(front.origin);
  await addOrigin(context, id, page);
  await page.evaluate(() => {
    const got: { type: string }[] = [];
    Object.assign(window, { got });
    window.addEventListener("message", ({ data }) => ["nd-extension:public-key", "nd-extension:reload"].includes(data?.type) && got.push(data));
  });
});
test.afterEach(async () => {
  await context.close();
  for (const site of [front, staging]) site.close();
});

/** ページから求め、届いた答えを返す */
async function ask(type: "public-key" | "reload"): Promise<unknown> {
  await page.evaluate((request) => {
    (window as unknown as { got: unknown[] }).got.length = 0;
    window.postMessage({ type: `nd-extension:${request}-request` }, location.origin);
  }, type);
  const got = () => page.evaluate(() => (window as unknown as { got: unknown[] }).got[0]);
  await expect.poll(got).toBeDefined();
  return got();
}

test("フォルダーが新しくなっていれば読み込み直し、開いたままのページで、足したオリジンと鍵がそのまま使える", async () => {
  const key = await ask("public-key");
  expect(await ask("reload")).toEqual({ type: "nd-extension:reload", when: "unchanged" });
  setVersion(NEW);
  expect(await ask("reload")).toEqual({ type: "nd-extension:reload", when: "now" });
  await expect.poll(mark).toBe(NEW);
  expect(await ask("public-key")).toEqual(key);
});

test("API のホストの権限が無い前の版から更新しても、止まらず、許可の窓も出ずに、権限が付く", async () => {
  const manifest = join(folder, "manifest.json");
  const now = JSON.parse(readFileSync(manifest, "utf8")) as { host_permissions: string[] };
  const { host_permissions, ...before } = now;
  const granted = async () => {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    return worker.evaluate((origins) => chrome.permissions.contains({ origins }), host_permissions);
  };
  await context.close();
  writeFileSync(manifest, JSON.stringify(before));
  let id: string;
  ({ context, id } = await openChrome([`${front.origin}/*`], { extension: folder }));
  page = await context.newPage();
  await page.goto(front.origin);
  await addOrigin(context, id, page);
  expect(await granted()).toBe(false);

  writeFileSync(manifest, JSON.stringify({ ...now, version: NEW }));
  await page.evaluate(() => window.postMessage({ type: "nd-extension:reload-request" }, location.origin));
  await expect.poll(mark).toBe(NEW);
  await expect.poll(() => granted().catch(() => false)).toBe(true);
});

test("つないでいる間は読み込み直さずに操作を続け、切れてから読み込み直す", async () => {
  const nd = await new Front(page).listen();
  await nd.allow(context, staging.origin);
  const tab = await nd.open(staging.origin);
  setVersion(NEW);
  expect(await ask("reload")).toEqual({ type: "nd-extension:reload", when: "disconnected" });
  // 読み込み直すなら、1 秒もあれば切れる
  await page.waitForTimeout(1_000);
  expect(await nd.run(tab, "1 + 1")).toBe(2);
  expect(await mark()).toBe(OLD);
  expect(await nd.reason()).toBeUndefined();

  await nd.send({ type: "nd-extension:disconnect" });
  await expect.poll(mark).toBe(NEW);
  // 許したことも残り、窓を出さずにつながる
  await nd.connect(staging.origin);
  await expect.poll(async () => (await nd.answers()).at(-1)).toMatchObject({ type: "nd-extension:scope", origins: [staging.origin] });
});
