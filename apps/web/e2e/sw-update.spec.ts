import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { type Delivery, type Release, releases, serve } from "./support/releases.ts";

// Service Worker の版の入れ替え（#12 の決定 2）。版を 2 つ以上使う場面を、差し替えられる配信で確かめる。
// 切り替えるかの判断は test/sw/update.test.tsx、install と設定の値の引き継ぎの場合分けは test/sw/service-worker.test.ts が見る

test.use({ serviceWorkers: "allow" });
// 幅で変わる振る舞いではないので、1 つの幅だけで打つ
test.skip(({ viewport }) => viewport?.width !== 1280);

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

const status = (page: Page, path: string) => page.evaluate(async (url) => (await fetch(url)).status, path);
// 読み直すと消える印
const mark = (page: Page) => page.evaluate(() => void Object.assign(window, { ndMark: true }));
const marked = (page: Page) => page.evaluate(() => "ndMark" in window);

// 読み直されて、Service Worker の受け持ちも部品も next だけになるまで
async function expectSwitched(page: Page, old: Release, next: Release): Promise<void> {
  // 読み直しの途中は評価が失敗する
  // 切り替えてよいかは 5 秒ごとに確かめるので、次の回が来る長さまで待つ
  await expect.poll(() => marked(page).catch(() => true), { timeout: 15_000 }).toBe(false);
  await expect(page.getByText(WAITING)).toBeVisible();
  expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  expect(await cacheNames(page)).toEqual([nameOf(next)]);
  expect(await status(page, next.lazyChunk)).toBe(200);
  expect(await status(page, old.lazyChunk)).toBe(404);
}

// フロントの時計を進める。30 秒ごとに、裏の取得と install が進む間を実時間で少し空ける
async function pass(context: BrowserContext, seconds: number): Promise<void> {
  for (let left = seconds; left > 0; left -= 30) {
    await context.clock.fastForward(Math.min(left, 30) * 1000);
    await context.pages()[0]!.waitForTimeout(150);
  }
}

test("操作していないフロントは、反映から 5 分以内に、何も押さずに新しい版で開き直し、繰り返さない", async ({ context }) => {
  const [a, b] = versions as [Release, Release];
  await context.clock.install();
  const page = await openControlled(context);
  await mark(page);
  delivery.deploy(b);
  await pass(context, 300);
  await expectSwitched(page, a, b);

  // 次に探す回（2 分）と、続けて切り替えない間（3 分）を過ぎるまで見る
  await mark(page);
  await pass(context, 240);
  expect(await marked(page)).toBe(true);
});

test("操作が続いている間は切り替えず、どのタブも操作が無くなると、受け持ちの無いタブも含めて開き直す", async ({ context }) => {
  const [a, b] = versions as [Release, Release];
  await context.clock.install();
  // 初回の訪問のまま、Service Worker の受け持ちを持たないタブ
  const uncontrolled = await context.newPage();
  await uncontrolled.goto(delivery.url);
  const first = await openControlled(context);
  const second = await openControlled(context);
  expect(await uncontrolled.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
  await update(first, b);
  const pages = [first, second, uncontrolled];
  for (const page of pages) await mark(page);

  // 操作が無いとみなす 60 秒を過ぎるまで
  for (let i = 0; i < 3; i += 1) {
    await second.mouse.move(100 + i, 100);
    await pass(context, 30);
  }
  expect(await Promise.all(pages.map(marked))).toEqual([true, true, true]);

  await pass(context, 120);
  for (const page of pages) await expectSwitched(page, a, b);
});

test("ほかのタブに書きかけの文がある間は、どのタブも読み直さず、終わると切り替わる", async ({ context }) => {
  const [a, b] = versions as [Release, Release];
  await context.clock.install();
  const first = await openControlled(context);
  const second = await openControlled(context);
  // 入力欄が書きかけの間に持つロック（src/ui/draft.ts）
  await second.evaluate(
    () => new Promise<void>((ready) => void navigator.locks.request("nd-draft", { mode: "shared" }, () => (ready(), new Promise(() => {})))),
  );
  await update(first, b);
  for (const page of [first, second]) await mark(page);

  await pass(context, 120);
  expect(await cacheNames(first)).toEqual([nameOf(a), nameOf(b)].sort());
  expect(await Promise.all([first, second].map(marked))).toEqual([true, true]);

  await second.close();
  await pass(context, 30);
  await expectSwitched(first, a, b);
});

test("設定の値の応答が返らない間でも、自動で新しい版に切り替わる", async ({ context }) => {
  const [, b] = versions as [Release, Release];
  await context.clock.install();
  const page = await openControlled(context);
  await update(page, b);
  await mark(page);
  delivery.configHang();
  // 切り替えを頼むときに、今の Service Worker が応答を待っているようにする
  await page.evaluate(() => void fetch("/config.json").catch(() => {}));
  await pass(context, 60);
  await expect.poll(() => marked(page).catch(() => true), { timeout: 20_000 }).toBe(false);
  await expect(page.getByText(WAITING)).toBeVisible({ timeout: 15_000 });
  expect(await cacheNames(page)).toEqual([nameOf(b)]);
});

test("3 世代の更新の間も、旧い版のタブは自分の版のチャンクを取れる。開き直すと、つながらなくても、最後に読んだ設定の値を引き継いで最新の版になる", async ({ context }) => {
  const [a, b, c] = versions as [Release, Release, Release];
  const page = await openControlled(context);
  await update(page, b);
  expect(await status(page, a.lazyChunk)).toBe(200);
  expect(await cacheNames(page)).toEqual([nameOf(a), nameOf(b)].sort());

  delivery.config(NEW);
  expect(await config(page)).toBe(NEW);
  delivery.config(null);
  // b は待機のまま飛ばされる
  await update(page, c);
  expect(await status(page, a.lazyChunk)).toBe(200);
  delivery.down();

  const next = await reopen(context, c);
  expect(await config(next)).toBe(NEW);
  expect(await status(next, c.lazyChunk)).toBe(200);
});
