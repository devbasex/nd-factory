import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

// 人のマークから開くアカウントのメニュー（docs/nd-factory/detail/web-navigation.md の「ナビゲーション」、#2221）。
// 位置・重なり・フォーカスを見る。行の行き先と、ほかの一覧を出しているときの開き方は、単体テストの frame-app.test.tsx が見る。
// 幅はテストの中で決めるので、枠は 1 つだけで打つ

const DUMMY = "http://localhost:4174";
const TEAM = "/t/team_01935b4e-7c2a-7d10-8f3e-00000000a001";
// 見本のデータの、メニューの行と行き先。要対応が 1 件ある
const ROWS = [
  ["PC の動作環境に対応が必要です", /\/me\/machines\?item=environment&machine=/],
  [/^設定/, /\/me$/],
  ["シークレット", /\/me\?item=secrets$/],
  ["通知", /\/me\?item=notifications$/],
  ["所有PC", /\/me\/machines$/],
  ["ndf設定", /\/me\/ndf-settings$/],
  // 見本のプロジェクトは 2 件なので、一覧を開く
  ["プロジェクト", "/projects"],
  ["チーム", TEAM],
] as const;

test.skip(({ viewport }) => viewport!.width !== 1280, "幅はテストの中で変えるので、1 つの枠だけで見る");

const bar = (page: Page) => page.getByRole("toolbar", { name: "アクティビティバー" });
const mark = (page: Page) => page.locator('.nd-account > button[data-nav="account"]');
const panel = (page: Page) => page.locator(".nd-account > .nd-menu-panel");
const settingsLink = (page: Page) => panel(page).getByRole("link", { name: /^設定/ });

async function open(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 800 });
  await page.goto(`${DUMMY}/`);
  await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
}

for (const width of [800, 1280]) {
  test(`${width} px で、歯車でなく人のマークが一番下に出て、同じ行のメニューが横から上へ、端で切れずに開く`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, width);
    await expect(bar(page).getByRole("button", { name: "設定", exact: true })).toHaveCount(0);
    await expect(bar(page).getByRole("button").last()).toHaveAccessibleName("アカウントと設定 要対応 1 件");
    await expect(mark(page)).toHaveAttribute("title", "アカウントと設定 要対応 1 件");
    await expect(mark(page).locator("[data-count]")).toHaveText("1");
    // 一覧の下のアカウント欄は無く、入口は 1 つだけ
    await expect(page.locator(".nd-account")).toHaveCount(1);
    await expect(page.locator("#side .nd-account")).toHaveCount(0);

    await mark(page).click();
    await expect(panel(page).getByRole("link")).toHaveText(ROWS.map(([name]) => name));
    for (const [index, [, url]] of ROWS.entries()) await expect(panel(page).getByRole("link").nth(index)).toHaveAttribute("href", url);
    await expect(panel(page).locator(":scope > :first-child")).toContainText("2 チームに所属");
    const [button, box] = [(await mark(page).boundingBox())!, (await panel(page).boundingBox())!];
    expect(box.x).toBeGreaterThanOrEqual(button.x + button.width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(button.y + button.height);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    // サイドバー・本文・パネルの境目の線の下に隠れず、面の全体が手前に出る
    const covered = await panel(page).evaluate((e) => {
      const r = e.getBoundingClientRect();
      const hidden: string[] = [];
      for (let y = r.top + 8; y < r.bottom - 8; y += 16) for (let x = r.left + 8; x < r.right - 8; x += 1) if (!e.contains(document.elementFromPoint(x, y))) hidden.push(`${x},${y}`);
      return hidden;
    });
    expect(covered).toEqual([]);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
      expect(violations.map((v) => v.id), colorScheme).toEqual([]);
    }
  });
}

test("キーボードだけで開いて行を選び、Esc で閉じて人のマークへ戻る。矢印の移動はそのまま動く", async ({ page }) => {
  await open(page, 1280);
  await bar(page).getByRole("button", { name: "セッション", exact: true }).focus();
  await page.keyboard.press("End");
  await expect(mark(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(settingsLink(page)).toBeVisible();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(settingsLink(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect(mark(page)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(bar(page).getByRole("button", { name: "新しいセッション" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(mark(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/me$/);
});

test("外側を押すと閉じ、フォーカスは人のマークへ戻る。操作できる所を押したときは、そこへ移る", async ({ page }) => {
  await open(page, 1280);
  await mark(page).click();
  await expect(settingsLink(page)).toBeVisible();
  await page.mouse.click(1260, 400);
  await expect(panel(page)).toBeHidden();
  await expect(mark(page)).toBeFocused();
  await mark(page).click();
  await page.locator(".nd-teams > button").click();
  await expect(panel(page)).toBeHidden();
  await expect(page.locator(".nd-teams > button")).toBeFocused();
  await expect(page.locator(".nd-teams > .nd-menu-panel")).toBeVisible();
});
