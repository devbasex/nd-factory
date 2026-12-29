import { expect, type Page, test } from "@playwright/test";
import { smallTargets } from "./support/measure.ts";
import { closePanel, PANELS_MIN_WIDTH, panelToggle } from "./support/panel.ts";

// 会話の横のパネルの開閉と幅（docs/nd-factory/detail/web-panels.md の「会話から開くパネル」、#955）

const DUMMY = "http://localhost:4174";
const panel = (page: Page) => page.locator(".nd-panel");
const widthOf = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())?.width ?? 0;
const expectPanel = (page: Page, width: number) => expect.poll(() => widthOf(page, ".nd-panel")).toBe(width);

async function openConversation(page: Page, kind: string | null = "queue"): Promise<void> {
  await page.goto(`${DUMMY}/`);
  const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
  await page.goto(`${DUMMY}${href}${kind === null ? "" : `?panel=${kind}`}`);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
}

// パネルの左端を、x だけ動かして離す
async function dragBy(page: Page, x: number): Promise<void> {
  const box = (await panel(page).boundingBox())!;
  await page.mouse.move(box.x, 400);
  await page.mouse.down();
  await page.mouse.move(box.x + x, 400, { steps: 4 });
  await page.mouse.up();
}

test("覚えた幅で開き、窓を狭めるとサイドバーの幅を保って右の進捗から下限まで縮める。左右をどちらも最大にしても、会話の欄が 400 px 以上残り、横にはみ出さない", async ({ page }) => {
  test.skip(page.viewportSize()!.width !== 1280, "PC の幅だけで見る");
  // 配置を覚える前の端末に残る進捗の幅は、下限に収めて配置の初めの幅に引き継ぐ
  await page.addInitScript(() => window.localStorage.setItem("nd-panel-width", JSON.stringify({ progress: 1 })));
  await page.setViewportSize({ width: 1440, height: 900 });
  await openConversation(page);
  await expectPanel(page, 280);
  await dragBy(page, -280);
  await expectPanel(page, 560);
  const sashes = page.getByRole("separator", { name: "パネルの境目" });
  await page.setViewportSize({ width: 1100, height: 900 });
  await expectPanel(page, 280);
  await expect(sashes.last()).toHaveAttribute("aria-valuenow", String(1100 - 48 - 270 - 280));
  expect(await widthOf(page, ".nd-side")).toBe(270);
  expect(await widthOf(page, ".nd-local-main")).toBeGreaterThanOrEqual(400);

  // 1024 px の下限は panel-layout.spec.ts が見る
  await page.setViewportSize({ width: 1440, height: 900 });
  // 左・右・左の順に最大にし、右を最大にしたまま左を広げても守ることまで見る
  for (const [sash, key] of [[sashes.first(), "End"], [sashes.last(), "Home"], [sashes.first(), "End"]] as const) {
    await sash.focus();
    await page.keyboard.press(key);
    expect(await widthOf(page, ".nd-local-main")).toBeGreaterThanOrEqual(400);
    expect(await widthOf(page, ".nd-panel")).toBeGreaterThanOrEqual(280);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});

test("見出しの「進捗」のボタンは、開閉しても、長い会話を送っても、会話の右上から動かず、フォーカスは開いたパネルと閉じたボタンへ移る", async ({ page }) => {
  test.skip(page.viewportSize()!.width !== 1280, "テストの中で幅を変える");
  // 会話のパネルの右端と上端からの距離で見る。640 px 未満では、留める見出しの 1 行目だけが箱を持つ（#1213）
  const placeIn = async (selector: string) => {
    const [toggle, box] = [await panelToggle(page).boundingBox(), await page.locator(selector).boundingBox()];
    // 幅を変えて描き直す間は、どちらも箱を持たないことがある
    return toggle === null || box === null ? null : [box.x + box.width - toggle.x - toggle.width, toggle.y - box.y].map(Math.round);
  };
  await page.setViewportSize({ width: 1024, height: 800 });
  await openConversation(page);
  const body = ".nd-panels .nd-body";
  const place = await placeIn(body);
  expect(await smallTargets(page)).toEqual([]);
  await closePanel(page);
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => placeIn(body)).toEqual(place);
  // 見出しと同じ行の右端にあり、見出しのほかの操作に重ならない
  const menu = (await page.locator(".nd-local-actions .nd-menu-button").first().boundingBox())!;
  const toggle = (await panelToggle(page).boundingBox())!;
  expect(toggle.x).toBeGreaterThanOrEqual(menu.x + menu.width);
  await page.locator(body).evaluate((e) => e.scrollTo(0, 0));
  expect((await panelToggle(page).boundingBox())!.y).toBe(toggle.y);
  // 閉じたまま読み込み直しても、閉じている
  await page.reload();
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await panelToggle(page).press("Enter");
  await expect(panel(page)).toBeFocused();
  await expect.poll(() => placeIn(body)).toEqual(place);
  await closePanel(page);

  await page.setViewportSize({ width: PANELS_MIN_WIDTH - 1, height: 800 });
  const head = ".nd-local-head .nd-chat-head";
  await expect.poll(async () => (await placeIn(head))?.[0]).toBe(0);
  const narrow = await placeIn(head);
  await panelToggle(page).click();
  await expect(panel(page)).toBeFocused();
  await panel(page).getByRole("button", { name: "閉じる" }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(panelToggle(page)).toBeFocused();
  expect(await placeIn(head)).toEqual(narrow);
});
