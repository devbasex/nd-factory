import { expect, type Page, test } from "@playwright/test";
import { waitingList } from "./support/panel.ts";

// ダミーの mode の scenario と connection で、フロントの状態が変わる。
// 一覧のページ（承認待ち・問い合わせ R16）は、空の scenario で空の状態を出す（対象を 1 件読むページは「見つからない」を出す）

const LIST = "http://localhost:4174/approvals";
// 一覧の状態。640 px 以上ではサイドバーの一覧で見る
const state = (page: Page) => waitingList(page).locator("[data-state]").first();

for (const [scenario, shown] of [
  ["normal", "rows"],
  ["empty", "empty"],
  ["error", "error"],
  ["notFound", "notFound"],
] as const) {
  test(`scenario=${scenario} は ${shown} の状態を出す`, async ({ page }) => {
    await page.goto(`${LIST}?scenario=${scenario}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("承認待ち・問い合わせ");
    await expect(state(page)).toHaveAttribute("data-state", shown);
  });
}

test("scenario=slow は読み込み中の後に行を出す", async ({ page }) => {
  await page.goto(`${LIST}?scenario=slow`);
  await expect(state(page)).toHaveAttribute("data-state", "loading");
  // 承認待ち・問い合わせはプロジェクトの一覧を読んでから節を読むので、遅れが重なる（描き分けの組の settled と同じ待ち）
  await expect(state(page)).toHaveAttribute("data-state", "rows", { timeout: 10_000 });
});

test("connection=offline は帯を出し、保存しないページは「つながると読めます」", async ({ page }) => {
  await page.goto("http://localhost:4174/t/team_1?item=audit&connection=offline");
  await expect(page.getByRole("status").filter({ hasText: "オフライン" })).toBeVisible();
  await expect(page.locator("main").getByText("オンラインになると表示できます")).toBeVisible();
});

test("connection=pending は確定待ちの数を帯に出す", async ({ page }) => {
  await page.goto(`${LIST}?connection=pending`);
  await expect(page.getByText("確定待ち 1 件")).toBeVisible();
});
