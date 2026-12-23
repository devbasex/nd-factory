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

  await mark(page);
  await pass(context, 600);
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

  for (let i = 0; i < 8; i += 1) {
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

  await pass(context, 600);
  expect(await cacheNames(first)).toEqual([nameOf(a), nameOf(b)].sort());
  expect(await Promise.all([first, second].map(marked))).toEqual([true, true]);

  await second.close();
  await pass(context, 30);
  await expectSwitched(first, a, b);
});

test("待っている版よりさらに新しい版が配信されていれば、1 回の自動の切り替えで最新の版になり、繰り返さない", async ({ context }) => {
  const [a, b, c] = versions as [Release, Release, Release];
  await context.clock.install();
  const page = await openControlled(context);
  await update(page, b);
  await mark(page);
  delivery.deploy(c);
  // 新しい版を探す 2 分ごとの回より前に、操作が無いことで切り替わる。切り替えの途中は時計を飛ばさない（探す上限も過ぎてしまう）
  await pass(context, 60);
  await expectSwitched(page, a, c);

  await mark(page);
  await pass(context, 600);
  expect(await marked(page)).toBe(true);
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

test("新しい版のファイルを取れなければ、今の版で使い続け、読み直さない", async ({ context }) => {
  const [a, b] = versions as [Release, Release];
  await context.clock.install();
  const page = await openControlled(context);
  await mark(page);
  delivery.deploy({ ...b, files: new Map([...b.files].filter(([path]) => path !== b.lazyChunk)) });
  await pass(context, 600);
  expect(await marked(page)).toBe(true);
  expect(await status(page, a.lazyChunk)).toBe(200);

  // 配信が直れば、次に探した回で切り替わる
  delivery.deploy(b);
  await pass(context, 300);
  await expectSwitched(page, a, b);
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
