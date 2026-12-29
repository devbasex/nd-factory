import { expect, type Page, test } from "@playwright/test";
import { paneled } from "./support/panel.ts";

// 設定のパネル（docs/nd-factory/panel-layout.md の「設定のパネル」、#1647）の並べ方と、幅が変わったときの入力とフォーカス。
// 開く場所・URL・探す・つながらない間の表示は test/panels-app.test.tsx が見る

const DUMMY = "http://localhost:4174";
const tab = (page: Page, kind: string) => page.locator(`.nd-panels .dv-tab:has([data-layout-tab="${kind}"])`);

test("設定のパネルは、上に探す欄、左に区分、右に項目を並べる。幅が 640 px と 1024 px を跨いでも、入力の途中の値とフォーカスを保ち、会話のタブは前の会話のまま残る", async ({ page }) => {
  test.skip(page.viewportSize()!.width !== 1280, "1 つの幅から始め、テストの中で幅を変える");
  await page.goto(`${DUMMY}/`);
  const chatPath = (await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href"))!;
  await page.goto(`${DUMMY}${chatPath}`);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
  await page.locator('[data-activity-item="account"]').click();
  await page.locator('.nd-account a[href="/me"]').click();
  const settings = page.locator('.nd-panels [data-panel-host="settings"]');
  await expect(settings.locator('[data-item="notifications"]')).toBeVisible();
  const boxes = await Promise.all([settings.getByRole("searchbox", { name: "設定を探す" }), settings.getByRole("navigation", { name: "設定の区分" }), settings.locator('[data-item="notifications"]')].map(async (part) => (await part.boundingBox())!));
  const [top, left, right] = [boxes[0]!, boxes[1]!, boxes[2]!];
  expect(top.y + top.height).toBeLessThanOrEqual(left.y);
  expect(left.x + left.width).toBeLessThanOrEqual(right.x);

  const name = page.locator('main [data-item="profile"]');
  await name.locator(".nd-settings-head").click();
  const box = name.getByRole("textbox").first();
  await box.fill("acme-half");
  // 作り直していないことを、要素そのものが同じかで見る
  const before = (await box.elementHandle())!;
  for (const width of [900, 1280, 360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.locator(".nd-panels")).toHaveCount(paneled({ width }) ? 1 : 0);
    await expect(box, `${width}`).toBeVisible();
    await expect(box, `${width}`).toHaveValue("acme-half");
    await expect(box, `${width}`).toBeFocused();
    expect(await box.evaluate((element, old) => element === old, before), `${width}`).toBe(true);
    await expect(page.locator("main")).toHaveCount(1);
  }
  await tab(page, "chat").click();
  await expect(page).toHaveURL(`${DUMMY}${chatPath}`);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
});
