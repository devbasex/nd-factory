import { expect, type Page, test } from "@playwright/test";
import { code, expectInside, LIST, menuButton, menuItem, open, openList, openMenu, panel, stateText, typeAtEnd, writes } from "./support/editor-session.ts";

// ファイルのタブのメニュー（#2673。docs/nd-factory/editor-tabs.md の「メニュー」）。
// 本物のクリップボードでの切り取り・コピー・貼り付けと、狭いエディターと 390 px で 1 つにまとまる配置を見る。
// 押せない項目と理由・選んでいないときと書けないときの動き・下の帯の「保存」は test/editor-menu.test.tsx と test/editor-panel.test.tsx が見る。
// 貼り付けを断られたときの知らせは、WebKit と Firefox の枠の editor-paste-denied.spec.ts が見る

const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
const field = (page: Page) => panel(page).locator(".cm-search input[name=search]");
/** メニューを開いて項目を選ぶ */
async function choose(page: Page, menu: string, item: string): Promise<void> {
  await openMenu(page, menu);
  await menuItem(page, item).click();
}
/** 開いているメニューの項目の名前 */
const itemNames = (page: Page) => panel(page).locator(".nd-menu-panel:visible .nd-menu-item .nd-menu-name");

test.beforeEach(async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
});

const ALL_ITEMS = ["保存", "名前の変更", "パスのコピー", "閉じる", "元に戻す", "やり直す", "切り取り", "コピー", "貼り付け", "すべて選択", "ファイルの中の検索と置換", "リポジトリの検索"];

test("メニューから、保存・元に戻す・やり直す・切り取り・コピー・貼り付け・すべて選択・検索ができる", async ({ page }) => {
  const { files } = await open(page);
  await openList(page);
  await expect(menuButton(page, "メニュー")).toBeHidden();
  await typeAtEnd(page, " // 追記");
  await choose(page, "編集", "元に戻す");
  await expect(code(page)).not.toContainText("// 追記");
  await choose(page, "編集", "やり直す");
  await expect(code(page)).toContainText("// 追記");
  await choose(page, "編集", "すべて選択");
  await choose(page, "編集", "コピー");
  await expect.poll(() => clipboard(page)).toBe(`${LIST} // 追記`);
  await choose(page, "編集", "切り取り");
  await expect(code(page)).toHaveText("");
  await choose(page, "編集", "貼り付け");
  await expect(code(page)).toContainText("// 追記");
  // 選んだ後は、フォーカスが本文にある
  await expect(code(page)).toBeFocused();
  await choose(page, "ファイル", "保存");
  await expect(stateText(page)).toHaveText("保存済み");
  await choose(page, "検索", "ファイルの中の検索と置換");
  await expect(field(page)).toBeFocused();
  expect(writes(files).map((write) => (write.op === "write" ? write.content : null))).toEqual([`${LIST} // 追記`]);
  await expectInside(page);
});

test("狭いサブペインでは、同じ項目を「⋯ メニュー」1 つから使える", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await openList(page);
  const pane = page.locator('.nd-panels .dv-groupview:has([data-layout-tab="editor"])');
  await pane.locator(".nd-layout-menu > .nd-menu-button").click();
  await pane.locator('[data-control="move-to-sub"]').click();
  await expect(menuButton(page, "メニュー")).toBeVisible();
  for (const name of ["ファイル", "編集", "検索"]) await expect(menuButton(page, name)).toBeHidden();
  await openMenu(page, "メニュー");
  await expect(itemNames(page)).toHaveText(ALL_ITEMS);
  await expectInside(page);
});

test.describe("390 px", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("題の行の「⋯」1 つから同じ項目を使え、押す所は 44 px 以上ある。リポジトリの検索は検索のページの名前の欄へ移り、戻るとファイルに戻る", async ({ page }) => {
    await open(page);
    await openList(page);
    await expect(panel(page).locator('[data-part="editor-menu"]')).toHaveCount(0);
    await openMenu(page, "メニュー");
    await expect(itemNames(page)).toHaveText(ALL_ITEMS);
    for (const button of [menuButton(page, "メニュー"), ...(await panel(page).locator(".nd-menu-panel:visible button").all())]) {
      const box = (await button.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    await page.keyboard.press("Escape");
    await typeAtEnd(page, " // 追記");

    await choose(page, "メニュー", "リポジトリの検索");
    await expect(page.getByRole("searchbox", { name: "ファイルの名前" })).toBeFocused();
    await page.goBack();
    await expect(code(page)).toContainText("// 追記");
  });
});
