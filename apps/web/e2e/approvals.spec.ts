import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { smallTargets } from "./support/measure.ts";
import { waitingList } from "./support/panel.ts";

// R16 承認待ち・問い合わせの主な流れを、生成したサンプルのダミーで通して確かめる（#28 の受け入れ条件 7）。並びの細かな場合分け・却下・資料が変わったとき・
// つながらないとき・通知から開いたときは、単体テスト（test/screens.test.tsx・test/decision-screens.test.tsx）が確かめる。
// 見本の ID は packages/contracts/src/operations/decisions.ts の見本と同じ

const DUMMY = "http://localhost:4174";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d002";

const button = (page: Page, name: string) => page.locator("main").getByRole("button", { name, exact: true });

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test("自分の答えを待つものが先に並び、行を押すと同じページで材料が開き、「承認」の 1 手で答え済みになる", async ({ page }) => {
  await page.goto(`${DUMMY}/approvals`);
  const list = waitingList(page);
  await expect(list.locator('[data-section="waiting"] [data-row]').first()).toBeVisible();
  expect(await list.locator("[data-section]").evaluateAll((all) => all.map((e) => e.getAttribute("data-section")))).toEqual(["waiting", "others"]);
  expect(await smallTargets(page)).toEqual([]);

  await list.locator(`[data-row="${APPROVAL}"]`).getByRole("link").click();
  await expect(page).toHaveURL(/\/approvals\?item=approval%3A/);
  await expect(page.locator("main [data-material]")).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);

  await button(page, "承認").click();
  // 確認のダイアログを出さない
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator('main [data-part="answered-notice"]')).toContainText("回答済み");
  await expect(list.locator(`[data-row="${APPROVAL}"]`)).toHaveCount(0);
});
