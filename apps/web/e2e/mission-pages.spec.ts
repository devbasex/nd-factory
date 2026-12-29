import { expect, type Page, test } from "@playwright/test";
import { serveLocal } from "./support/local-server.ts";
import { missionWorld, TALK } from "./support/mission-world.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// ミッションのセッションの「シナリオ」のパネル（#2771）の、ブラウザーが計算する行の高さとはみ出し。
// 開始のページ・送る文・タブの出し入れ・テーマのページは単体テスト（apps/web/test/mission-app.test.tsx）が確かめる

const panel = (page: Page) => page.locator('.nd-panel[data-panel="scenarios"]');

test("「シナリオ」の行は 1 行を保ち、横のパネルでも、スマートフォンの幅の全面でも横にはみ出さない", async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, missionWorld());
  await signIn(page, TALK);
  const heights = () => panel(page).locator(".nd-scenario-row").evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
  await expect(panel(page).locator("[data-scenario]")).toHaveCount(3);
  expect(new Set(await heights()).size).toBe(1);
  expect(await panel(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);

  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(TALK);
  await expect(page.locator('[data-part="mission-start"]')).toBeVisible();
  await page.locator(".nd-head-menu .nd-menu-button").click();
  await page.locator(".nd-head-menu").getByRole("button", { name: "設定を進める", exact: true }).click();
  await expect(panel(page)).toBeVisible();
  expect(new Set(await heights()).size).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});
