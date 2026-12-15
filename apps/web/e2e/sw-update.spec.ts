import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { type Delivery, type Release, releases, serve } from "./support/releases.ts";

// Service Worker の版の入れ替え（#12 の決定 2）。版を 2 つ以上使う場面を、差し替えられる配信で確かめる

test.use({ serviceWorkers: "allow" });
// 幅で変わる振る舞いではないので、1 つの幅だけで打つ
test.skip(({ viewport }) => viewport?.width !== 1280);

const OLD = "https://api.example.com";
const NEW = "https://api2.example.com";
const WAITING = "サインインの設定を待っています";

let delivery: Delivery;
let versions: Release[];

test.beforeEach(async () => {
  versions = await releases(3);
  delivery = await serve(versions[0]!);
});

// 打たない幅でも afterEach は呼ばれる
test.afterEach(() => delivery?.close());

const cacheNames = (page: Page) => page.evaluate(async () => (await caches.keys()).filter((n) => n.startsWith("nd-shell-")).sort());
const nameOf = (release: Release) => `nd-shell-${release.version}`;
const config = (page: Page) =>
  page.evaluate(async () => ((await (await fetch("/config.json")).json()) as { api_url: string }).api_url);

// 開いて、Service Worker の制御と設定の値の保存を待つ
async function openControlled(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto(delivery.url);
  await expect(page.getByText(WAITING)).toBeVisible();
  await page.evaluate(async () => void (await navigator.serviceWorker.ready));
  await expect
    .poll(() => page.evaluate(async () => (await caches.match("/config.json")) !== undefined))
    .toBe(true);
  await page.reload();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  return page;
}

// 反映した版の install が終わり、待機するまで
async function update(page: Page, release: Release): Promise<void> {
  delivery.deploy(release);
  await page.evaluate(async () => void (await (await navigator.serviceWorker.ready).update()));
  await expect.poll(() => cacheNames(page)).toContain(nameOf(release));
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const registration = await navigator.serviceWorker.ready;
        return registration.installing === null && registration.waiting !== null;
      }),
    )
    .toBe(true);
}

// すべてのタブを閉じて開き直し、待機していた版が有効になるまで
async function reopen(context: BrowserContext, release: Release): Promise<Page> {
  for (const page of context.pages()) await page.close();
  let page: Page | undefined;
  await expect(async () => {
    await page?.close();
    // 閉じた直後は旧い版が残るので、有効になるまで開き直す
    page = await context.newPage();
    await page.goto(delivery.url);
    expect(await cacheNames(page)).toEqual([nameOf(release)]);
  }).toPass({ timeout: 20_000 });
  await expect(page!.getByText(WAITING)).toBeVisible();
  return page!;
}

test("旧い版のタブは新しい版を反映した後も自分の版のチャンクを取れ、開き直すと新しい版になる", async ({ context }) => {
  const [a, b] = versions as [Release, Release];
  const page = await openControlled(context);
  await update(page, b);

  expect(await status(page, a.lazyChunk)).toBe(200);
  expect(await cacheNames(page)).toEqual([nameOf(a), nameOf(b)].sort());

  const next = await reopen(context, b);
  expect(await status(next, b.lazyChunk)).toBe(200);
});

const switchButton = (page: Page) => page.getByRole("button", { name: "新しいバージョンに切り替える" });
const status = (page: Page, path: string) => page.evaluate(async (url) => (await fetch(url)).status, path);
// 読み直すと消える印
const mark = (page: Page) => page.evaluate(() => void Object.assign(window, { ndMark: true }));
const marked = (page: Page) => page.evaluate(() => "ndMark" in window);

// 読み直されて、Service Worker の受け持ちも部品も next だけになるまで
async function expectSwitched(page: Page, old: Release, next: Release): Promise<void> {
  // 読み直しの途中は評価が失敗する
  await expect.poll(() => marked(page).catch(() => true)).toBe(false);
  await expect(page.getByText(WAITING)).toBeVisible();
  await expect(switchButton(page)).toBeHidden();
  expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  expect(await cacheNames(page)).toEqual([nameOf(next)]);
  expect(await status(page, next.lazyChunk)).toBe(200);
  expect(await status(page, old.lazyChunk)).toBe(404);
}

test("新しい版が待つと知らせが出て、押すまでは読み直しても切り替わらず、押すと新しい版で開き直す", async ({ context }) => {
  const [a, b] = versions as [Release, Release];
  const page = await openControlled(context);
  await expect(switchButton(page)).toBeHidden();
  await update(page, b);
  await expect(switchButton(page)).toBeVisible();

  await page.reload();
  await expect(switchButton(page)).toBeVisible();
  expect(await cacheNames(page)).toEqual([nameOf(a), nameOf(b)].sort());
  expect(await status(page, a.lazyChunk)).toBe(200);

  await mark(page);
  await switchButton(page).click();
  await expectSwitched(page, a, b);
});

test("開いているタブの 1 つで切り替えると、受け持ちの無いタブも含めて、どのタブも新しい版で開き直す", async ({ context }) => {
  const [a, b] = versions as [Release, Release];
  // 初回の訪問のまま、Service Worker の受け持ちを持たないタブ
  const uncontrolled = await context.newPage();
  await uncontrolled.goto(delivery.url);
  const first = await openControlled(context);
  const second = await openControlled(context);
  expect(await uncontrolled.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
  await update(first, b);
  const pages = [first, second, uncontrolled];
  for (const page of pages) {
    await expect(switchButton(page)).toBeVisible();
    await mark(page);
  }

  await first.bringToFront();
  await switchButton(first).click();
  for (const page of pages) await expectSwitched(page, a, b);
});

test("ほかのタブに書きかけの文がある間は、押しても切り替えず、どのタブも読み直さない", async ({ context }) => {
  const [a, b] = versions as [Release, Release];
  const first = await openControlled(context);
  const second = await openControlled(context);
  // 入力欄が書きかけの間に持つロック（src/ui/draft.ts）
  await second.evaluate(
    () => new Promise<void>((ready) => void navigator.locks.request("nd-draft", { mode: "shared" }, () => (ready(), new Promise(() => {})))),
  );
  await update(first, b);
  for (const page of [first, second]) await mark(page);

  await switchButton(first).click();
  await expect(first.getByText("入力中のメッセージがあるので切り替えていません")).toBeVisible();
  expect(await cacheNames(first)).toEqual([nameOf(a), nameOf(b)].sort());
  expect(await Promise.all([first, second].map(marked))).toEqual([true, true]);

  await second.close();
  await switchButton(first).click();
  await expectSwitched(first, a, b);
});

test("新しい版の install の後も旧い版のタブは旧い設定の値を読み、開き直すと新しい値になる", async ({ context }) => {
  const [a, b] = versions as [Release, Release];
  const page = await openControlled(context);
  expect(await config(page)).toBe(OLD);

  delivery.config(NEW);
  await update(page, b);
  delivery.down();
  expect(await config(page)).toBe(OLD);
  expect(await cacheNames(page)).toEqual([nameOf(a), nameOf(b)].sort());

  const next = await reopen(context, b);
  expect(await config(next)).toBe(NEW);
});

test("更新で設定を読めなくても、旧い版で保存した値を引き継いでオフラインで開ける", async ({ context }) => {
  const [, b] = versions as [Release, Release];
  const page = await openControlled(context);

  delivery.config(null);
  await update(page, b);
  delivery.down();

  const next = await reopen(context, b);
  expect(await config(next)).toBe(OLD);
});

test("3 世代の更新で、待機を飛ばした版があっても、旧い版のタブが最後に読んだ値を引き継ぐ", async ({ context }) => {
  const [, b, c] = versions as [Release, Release, Release];
  const page = await openControlled(context);
  await update(page, b);

  delivery.config(NEW);
  expect(await config(page)).toBe(NEW);
  delivery.config(null);
  await update(page, c);
  delivery.down();

  const next = await reopen(context, c);
  expect(await config(next)).toBe(NEW);
});

test("初回の訪問の後は、install で設定を読めなくても、ページが渡した値でオフラインで開ける", async ({ context }) => {
  const page = await context.newPage();
  // ページの 1 回目の読み出しの後は、配信が設定を返さない
  delivery.configOnce();
  await page.goto(delivery.url);
  await expect(page.getByText(WAITING)).toBeVisible();
  await expect
    .poll(() => page.evaluate(async () => (await caches.match("/config.json")) !== undefined))
    .toBe(true);
  delivery.down();

  await page.goto(`${delivery.url}/p/prj_x/approvals/apr_y`);
  await expect(page.getByText(WAITING)).toBeVisible();
});
