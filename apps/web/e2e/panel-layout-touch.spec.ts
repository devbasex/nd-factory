import { expect, type Page, test } from "@playwright/test";

// タッチの端末で、Dockview のタブをドラッグして動かせるか（docs/nd-factory/panel-layout.md の「まだ確かめていないこと」、#1643）。
// タッチの端末の枠（playwright.config.ts の TOUCH_PROJECT。1024 px 以上でタッチを持つ）だけで打つ

const DUMMY = "http://localhost:4174";

const groups = (page: Page) =>
  page.locator(".nd-panels .dv-groupview").evaluateAll((views) =>
    views
      .filter((view) => view.getBoundingClientRect().width > 0)
      .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x)
      .map((view) => [...view.querySelectorAll("[data-layout-tab]")].map((tab) => tab.getAttribute("data-layout-tab"))),
  );

/** 指で from を押さえ、to まで動かして離す。Chromium の端末の操作（CDP）で、本物の指と同じタッチとポインターの事象を起こす */
async function touchDrag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const point = (at: { x: number; y: number }) => [{ x: at.x, y: at.y, id: 1 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(from) });
  // Dockview は、指を置いて 250 ms 経ってから動かすとドラッグを始め（スクロールと分ける）、500 ms 動かさないとタブのメニューを開いてドラッグをやめる。
  // その間で動かし始める
  await page.waitForTimeout(300);
  const steps = 10;
  for (let step = 1; step <= steps; step += 1) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point({ x: from.x + ((to.x - from.x) * step) / steps, y: from.y + ((to.y - from.y) * step) / steps }) });
    await page.waitForTimeout(30);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

const center = async (page: Page, selector: string) => {
  const box = (await page.locator(selector).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

test("タッチの端末で、タブを指で押さえて別のペインのタブの列へ落とすとそのタブになり、端へ落としても分かれず、出ていないペインの側の端へ落とすと現れる。サイドバーの上端へは落とせない", async ({ page }) => {
  await page.goto(`${DUMMY}/`);
  const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
  await page.goto(`${DUMMY}${href}?panel=queue`);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
  expect(await groups(page)).toEqual([["side"], ["chat"], ["progress"]]);
  const tabs = '.nd-panels .dv-groupview:has([data-layout-tab="chat"]) .dv-void-container';
  const progressTab = '.nd-panels .dv-tab:has([data-layout-tab="progress"])';
  const side = (await page.locator("#side").boundingBox())!;
  await touchDrag(page, await center(page, progressTab), { x: side.x + side.width / 2, y: side.y + 8 });
  expect(await groups(page)).toEqual([["side"], ["chat"], ["progress"]]);
  await touchDrag(page, await center(page, progressTab), await center(page, tabs));
  await expect.poll(() => groups(page)).toEqual([["side"], ["chat", "progress"]]);
  const content = (await page.locator('.nd-panels .dv-groupview:has([data-layout-tab="chat"]) .dv-content-container').boundingBox())!;
  const dropAt = async (x: number, y: number) => touchDrag(page, await center(page, progressTab), { x: content.x + content.width * x, y: content.y + content.height * y });
  await dropAt(0.05, 0.5);
  expect(await groups(page)).toEqual([["side"], ["chat", "progress"]]);
  await dropAt(0.9, 0.5);
  await expect.poll(() => groups(page)).toEqual([["side"], ["chat"], ["progress"]]);
});
