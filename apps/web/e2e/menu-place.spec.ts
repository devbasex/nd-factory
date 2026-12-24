import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { menuOutside } from "./support/measure.ts";
import { layoutTab } from "./support/panel.ts";

// メニューの面が窓の中に開くこと（docs/nd-factory/detail/web-ui.md の「⋯」のメニューの項目、#2274）。
// 順番待ちの行は queue-order.spec.ts、設定の認証の行は machine-register.spec.ts が同じ測り方で見る

const DUMMY = "http://localhost:4174";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";

const group = (page: Page, kind: string) => page.locator(`.nd-panels .dv-groupview:has([data-layout-tab="${kind}"])`);

/** 進捗を開いた会話を出す */
async function openConversation(page: Page): Promise<void> {
  await page.goto(`${DUMMY}/`);
  const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
  await page.goto(`${DUMMY}${href}?panel=queue`);
  await expect(page.locator(".nd-panel")).toBeVisible();
}

/** メニューを開き、面と全部の項目が窓の中で見えることを確かめて、Escape で閉じる */
async function checkMenu(page: Page, menu: Locator, name: string): Promise<void> {
  const button = menu.locator(":scope > .nd-menu-button");
  await button.click();
  expect(await menuOutside(menu.locator(":scope > .nd-menu-panel")), name).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
}

/** 一覧の先頭と、窓の下端に寄せた末尾の行の「⋯」 */
async function checkSessionRows(page: Page): Promise<void> {
  const rows = page.locator(".nd-sessions .nd-session-menu:visible");
  await checkMenu(page, rows.first(), "一覧の先頭の行");
  await rows.last().evaluate((el) => el.scrollIntoView({ block: "end" }));
  await checkMenu(page, rows.last(), "一覧の末尾の行");
}

async function checkHeaderAndSettings(page: Page): Promise<void> {
  await page.goto(`${DUMMY}/t/${TEAM}?item=members`);
  // 中身を読み終えると設定を描き直すので、終わってからメニューを開く
  await expect(page.locator('main [data-invitation]').first()).toBeVisible();
  await checkMenu(page, page.locator('main [data-part="team-select"] > .nd-menu'), "設定のチームの切り替え");
  await checkMenu(page, page.locator(".nd-teams"), "ヘッダーのチームの切り替え");
  await checkMenu(page, page.locator(".nd-account:visible"), "アカウント");
}

test.describe("PC の幅", () => {
  test.skip(({ viewport }) => viewport!.width !== 1280, "幅は中で決める");

  for (const width of [1280, 800]) {
    test(`${width} px で、サイドバー・会話・進捗の「⋯」の面と項目が窓の中に収まる`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await openConversation(page);
      for (const kind of ["progress", "chat", "session"]) {
        // 2 列の形では、会話と進捗が同じ組のタブになる
        if (kind !== "session") await layoutTab(page, kind).click();
        await checkMenu(page, group(page, kind).locator(".nd-layout-menu"), kind);
      }
    });
  }

  test("進捗の「⋯」は、ボタンの右端にそろえて左へ開き、axe の違反が無い", async ({ page }) => {
    await openConversation(page);
    const menu = group(page, "progress").locator(".nd-layout-menu");
    await menu.locator(".nd-menu-button").click();
    const [button, panel] = [(await menu.locator(".nd-menu-button").boundingBox())!, (await menu.locator(".nd-menu-panel").boundingBox())!];
    expect(Math.abs(panel.x + panel.width - (button.x + button.width))).toBeLessThanOrEqual(1);
    expect(Math.abs(panel.y - (button.y + button.height))).toBeLessThanOrEqual(1);
    const { violations } = await new AxeBuilder({ page }).include(".nd-panels-root").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => v.id)).toEqual([]);
  });

  test("上下のどちらにも空きが足りない低い窓では、面が窓の中に縮み、中をスクロールして全部の項目を読める", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 300 });
    await openConversation(page);
    await checkSessionRows(page);
    await checkMenu(page, page.locator(".nd-head-menu"), "会話の見出し");
  });

  test("会話の見出し・一覧の行・アカウント・チームの切り替えの面が窓の中に収まる", async ({ page }) => {
    await openConversation(page);
    await checkMenu(page, page.locator(".nd-head-menu"), "会話の見出し");
    await checkSessionRows(page);
    await checkHeaderAndSettings(page);
  });
});

test("390 px で、会話の見出し・一覧の行・アカウント・チームの切り替えの面が窓の中に収まる", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "スマートフォンの幅だけで見る");
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto(`${DUMMY}/`);
  await checkSessionRows(page);
  await page.goto(`${DUMMY}${await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href")}`);
  await checkMenu(page, page.locator(".nd-head-menu"), "会話の見出し");
  await checkHeaderAndSettings(page);
});
