import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";
import { goOffline, signIn, signInSaved, stubNetwork } from "./support/network.ts";
import { closePanel, panelToggle, showChat } from "./support/panel.ts";
import { type Delivery, type Release, releases, serve } from "./support/releases.ts";
import { stubUpdateWaiting } from "./support/update-waiting.ts";

// 手元の会話を開いている間の、新しい版への切り替え（#760）。読んでいた位置が残ること・帯が配置を崩さないこと。
// 失うものがある間は待つことは test/sw/holds-app.test.tsx と update.test.tsx が、知らせを押した後は update.test.tsx が見る

test.use({ serviceWorkers: "allow" });
// 幅は、幅で変わる試験の中で決める
test.skip(({ viewport }) => viewport?.width !== 1280);
// 1 件で幅と状態を続けて見るので、負荷のある機械では既定の 30 秒を超える
test.setTimeout(90_000);

/** 手元の会話を開く。origin は、版を差し替える配信の URL。渡さなければ、いつもの配信で開く */
async function openChat(context: BrowserContext, page: Page, search: string, origin = ""): Promise<LocalWorld> {
  const world = newWorld();
  world.replies["local_inputs.list"] = listOf([]);
  // 1 回に読む 50 チャンクより多くし、前の方は「古い分」を読み足さないと出ないようにする
  pushLines(world, Array.from({ length: 80 }, (_, i) => humanLine(i, ` ${"長い文です。".repeat(60)}`)));
  await context.clock.install();
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  // 版を差し替える配信では、Service Worker が設定の値を保存してからサインインする
  await (origin === "" ? signIn : signInSaved)(page, `${origin}${urlOf()}${search}`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 79 ");
  return world;
}

const mark = (page: Page) => page.evaluate(() => void Object.assign(window, { ndMark: true }));
const marked = (page: Page) => page.evaluate(() => "ndMark" in window);
/** 送った位置と高さの変化が描かれるまで。固定の時間を待たず、描画 2 回を待つ */
const painted = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
async function pass(page: Page, seconds: number): Promise<void> {
  for (let left = seconds; left > 0; left -= 30) {
    await page.clock.fastForward(30_000);
    await page.waitForTimeout(100);
  }
}

let delivery: Delivery | undefined;
test.afterEach(async () => {
  await delivery?.close();
  delivery = undefined;
});

test("切り替えの後も、同じ会話・同じパネル・同じ位置が出る", async ({ context, page }) => {
  const [first, next] = (await releases(2)) as [Release, Release];
  delivery = await serve(first, { loginReady: true });
  await openChat(context, page, "?panel=queue", delivery.url);
  // 受け持ちが決まるまで待つ
  await page.reload();
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 79 ");
  const panel = page.locator('.nd-panel[data-panel="queue"]');
  await expect(panel).toBeVisible();
  const flow = page.locator("main .nd-chat-flow");
  // 古い分まで戻って読む。1 回に 20 チャンクずつ読み足すので、出るまで読み足す
  await expect(async () => {
    const older = page.locator(".nd-chat-older button");
    if (await older.isVisible()) await older.click({ timeout: 500 });
    await expect(flow).toContainText("発言 20 ", { timeout: 500 });
  }).toPass();
  const reading = flow.locator("article", { hasText: "発言 20 " });
  const top = () => reading.evaluate((el) => Math.round(el.getBoundingClientRect().top));
  await expect
    .poll(async () => {
      await reading.evaluate((el) => (document.querySelector(".nd-panels .nd-body") ?? window).scrollBy(0, el.getBoundingClientRect().top - 150));
      await painted(page);
      return Math.abs((await top()) - 150);
    })
    .toBeLessThan(2);
  const url = page.url();

  delivery.deploy(next);
  await page.evaluate(async () => void (await (await navigator.serviceWorker.ready).update()));
  await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.ready).waiting !== null)).toBe(true);
  await mark(page);
  await pass(page, 90);
  // 切り替えてよいかは 5 秒ごとに確かめるので、次の回が来る長さまで待つ
  await expect.poll(() => marked(page).catch(() => true), { timeout: 20_000 }).toBe(false);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible({ timeout: 15_000 });
  expect(page.url()).toBe(url);
  await expect(panel).toBeVisible();
  await expect(reading).toBeVisible();
  await expect.poll(async () => Math.abs((await top()) - 150)).toBeLessThan(3);
  // 読み直しが続いても、末尾へ飛ばない
  await pass(page, 60);
  expect(Math.abs((await top()) - 150)).toBeLessThan(3);
});

type Measured = { header: Edge; side: Edge; panel: Edge; notice: Edge; strip: Edge; wide: number };
type Edge = { top: number; bottom: number } | null;

const measure = (page: Page): Promise<Measured> =>
  page.evaluate(() => {
    const edgeOf = (element: Element | null | undefined) => {
      const r = element?.getBoundingClientRect();
      return r === undefined || r.height === 0 ? null : { top: Math.round(r.top), bottom: Math.round(r.bottom) };
    };
    const rect = (selector: string) => edgeOf(document.querySelector(selector));
    return {
      header: rect(".nd-header"),
      side: rect(".nd-side"),
      panel: rect(".nd-panel"),
      notice: rect(".nd-update"),
      // パネルの配置（640 px 以上）では、サイドバーのほかのパネルは組のタブの列のすぐ下から始まる。タブの列と、タブの列を持たないサイドバーの上端は、ヘッダーの下端にそろう
      strip: rect('.nd-panels .dv-groupview:not(:has([data-layout-panel="side"])) > .dv-tabs-and-actions-container'),
      wide: document.documentElement.scrollWidth - innerWidth,
    };
  });

/** 会話の先頭と末尾のどちらまで送っても、ヘッダーが上端に固定され、左右のペインと帯の上端がそろう */
async function expectAligned(page: Page, state: string): Promise<void> {
  const { width } = page.viewportSize()!;
  for (const to of [0, 1e7]) {
    // 画像や開閉で高さが変わることがあるので、落ち着くまで送り直す
    for (let i = 0; i < 4; i += 1) {
      await page.evaluate((y) => (document.querySelector(".nd-panels .nd-body") ?? window).scrollTo(0, y), to);
      await painted(page);
    }
    const box = await measure(page);
    const at = `${width} px ${state} ${to}`;
    expect(box.header!.top, at).toBe(0);
    if (box.strip !== null) expect(box.strip.top, at).toBe(box.header!.bottom);
    const top = box.strip?.bottom ?? box.header!.bottom;
    if (box.panel !== null) expect(box.panel.top, at).toBe(top);
    if (box.notice !== null) expect(box.notice.top, at).toBe(top);
    // スマートフォンの幅では、サイドバーを出さない
    if (width >= 640) expect(box.side!.top, at).toBe(box.header!.bottom);
    else expect(box.side, at).toBeNull();
    expect(box.wide, at).toBeLessThanOrEqual(0);
  }
}

test("どの幅でも、古い版の知らせやオフラインの帯が出ていても、ヘッダーが上端に固定され、左右のペインの上端がそろい、知らせを押せる", async ({ context, page }) => {
  // 新しい版が待っている体にする。帯の配置だけを見るので、本物の版は入れない
  await stubUpdateWaiting(page);
  const world = await openChat(context, page, "?panel=queue");
  const panel = page.locator(".nd-panel");
  const notice = page.locator(".nd-update");
  const press = notice.getByRole("button", { name: "新しいバージョンに切り替える" });
  const resize = async (width: number) => {
    await page.setViewportSize({ width, height: 800 });
    // 640 px を跨ぐと枠を描き直すので、その幅の形になるまで待つ
    await expect(page.locator(".nd-side")).toBeVisible({ visible: width >= 640 });
  };
  await expect(panel).toBeVisible();
  await resize(1440);
  await expectAligned(page, "帯なし");

  // この版では読めない応答を返し、知らせを出す
  world.replies["local_inputs.list"] = { unexpected: true };
  await pass(page, 30);
  await expect(notice).toBeVisible();
  // 会話の横にパネルが並ぶ幅では、会話の末尾でも、パネルを開いたままでも押せる
  await expectAligned(page, "古い版の知らせ");
  await press.click({ trial: true });
  await closePanel(page);
  await expect(panel).toHaveCount(0);

  for (const width of [1440, 820, 360]) {
    await resize(width);
    await expect(notice).toBeVisible();
    await expectAligned(page, "古い版の知らせ（パネルなし）");
    await press.click({ trial: true });
  }
  // 2 列の形では、進捗は会話と同じ組のタブになる
  await resize(820);
  await panelToggle(page).click();
  await expect(panel).toBeVisible();
  await expectAligned(page, "進捗のタブ");
  await showChat(page);

  await goOffline(page);
  await expect(page.locator(".nd-banner[data-online='false']")).toBeVisible();
  for (const width of [820, 360, 1440]) {
    await resize(width);
    await expect(notice).toBeVisible();
    await expectAligned(page, "古い版の知らせとオフライン");
  }
});
