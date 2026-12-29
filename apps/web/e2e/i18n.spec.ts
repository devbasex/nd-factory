import { expect, test } from "@playwright/test";
import { overflowingLabels } from "./support/measure.ts";

// 英語の文は日本語より長いので、設定のページが英語でもはみ出さないことを見る。言語と時刻帯で文と日時が変わることは apps/web/test/frame-app.test.tsx が見る

test.use({ locale: "en-US" });

test("英語のブラウザーでも、設定の見出しとボタンとページが横にはみ出さない", async ({ page }) => {
  await page.goto("http://localhost:4174/me");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await expect(page.locator('main [data-state="loading"]')).toHaveCount(0);
  expect(await overflowingLabels(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
