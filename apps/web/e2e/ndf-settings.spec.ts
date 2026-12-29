import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { snapshotKinds } from "./support/device-db.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn } from "./support/network.ts";
import { CHANGE, change, changesOf, LONG, pull, serveNdfSettings as serve, TURNS } from "./support/ndf-settings-world.ts";

// ndf設定（R23。#752。docs/nd-factory/detail/ndf-settings.md）の、オフラインで読む前の値と、幅ごとの配置。
// スコープごとの値と、値の変更の送り方・反映の表示は単体テスト（apps/web/test/ndf-settings-screen.test.tsx）が確かめる

const setting = (page: Page, key: string) => page.locator(`[data-ndf-key="${key}"]`);
const effective = (page: Page, key: string) => setting(page, key).locator('[data-part="effective"]');
/** 横にはみ出さず、押す所と文字が小さすぎない */
async function fits(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
}
const scopeButton = (page: Page, name: string) => page.getByRole("group", { name: "スコープ" }).getByRole("button", { name, exact: true });

test("オフラインでは、読み取った時刻と前の値を出す", async ({ page, context }) => {
  await serve(page);
  await signIn(page, "/me/ndf-settings?scope=repo");
  await expect(effective(page, TURNS)).toHaveText("5 回");
  await expect(page.locator('[data-part="ndf-old"]')).toHaveCount(0);
  // 写しが端末に入るのを待ってから切る
  await expect.poll(() => snapshotKinds(page)).toContain("ndf-settings");
  await context.setOffline(true);
  await page.locator('[data-tab="me"]').click();
  await page.locator('[data-tab="ndf"]').click();
  await scopeButton(page, "リポジトリ").click();
  await expect(effective(page, TURNS)).toHaveText("5 回");
  await expect(page.locator('[data-part="ndf-old"]')).toBeVisible();
  await expect(page.locator('[data-part="ndf-read"] time').first()).toHaveText(/\d{4}\/\d{2}\/\d{2}/);
});

const LONG_REASON = "a-very-long-reason-without-any-break-in-it-a-very-long-reason-without-any-break-in-it";

test("長いキー・値・理由と、ためた変更の帯が、390 px と 834 px のどちらでも、はみ出さず重ならず、文字の対比を満たす", async ({ page }) => {
  const world = await serve(page);
  world.replies["ndf_setting_changes.get"] = changesOf([change(), change({ change_id: CHANGE.replace("f001", "f002"), key: LONG, state: "failed", text: LONG_REASON })], {
    pulls: [pull({ changes: [{ key: LONG, value: '"a-very-long-value-without-any-break-in-it-a-very-long-value-without-any-break"' }], state: "failed", number: null, problem: "push_refused", text: LONG_REASON }), pull()],
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await signIn(page, "/me");
  await expect(page.locator('[data-tab="ndf"]')).toBeVisible();
  // 幅の境目をまたぐと設定の枠が組み直され、ためた変更が消えるので、幅ごとに開き直す
  for (const width of [390, 834]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/me/ndf-settings?scope=pc&key=${LONG}`);
    await expect(setting(page, LONG).getByRole("table")).toBeVisible();
    await fits(page);
    await page.goto(`/me/ndf-settings?scope=repo&key=${TURNS}`);
    const edit = page.locator('[data-part="ndf-edit"]');
    await edit.getByLabel("値（回）").fill("7");
    await edit.getByRole("button", { name: "変更に加える" }).click();
    await expect(page.locator('[data-part="ndf-drafts"]').getByRole("button", { name: "Pull Request を作成" })).toBeInViewport();
    await fits(page);
  }
  expect((await new AxeBuilder({ page }).include('[data-settings="ndf"]').analyze()).violations).toEqual([]);
});
