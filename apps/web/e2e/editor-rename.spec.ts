import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { code, LIST, open, openList, panel, stateText, tree, typeAtEnd } from "./support/editor-session.ts";

// ファイルの名前の変更（#2760。docs/nd-factory/editor-tabs.md の「名前の変更」）。
// ツリーとタブの名前が替わり、書きかけ・元に戻す履歴・カーソル・送った位置・フォーカスが残ることと、行の「⋯」の見え方（ポインターを載せたとき・ポインターの無い端末の幅）を見る。
// 入口ごとのダイアログ・断る名前・送る順・接続が切れたときは test/editor-open-files.test.tsx と test/editor-rename.test.tsx が見る

const PATH = "src/invoice/list.ts";
const dialog = (page: Page) => page.getByRole("dialog", { name: "名前の変更" });
const field = (page: Page) => dialog(page).getByRole("textbox", { name: "新しい名前" });
const node = (page: Page, path: string) => tree(page).locator(`[data-file="${path}"]`);
const rowMenu = (page: Page, path: string, name: string) => node(page, path).getByRole("button", { name: `${name} の操作` });

async function openTree(page: Page): Promise<void> {
  await page.getByRole("toolbar", { name: "アクティビティバー" }).getByRole("button", { name: "リポジトリ", exact: true }).click();
  await node(page, "src").click();
  await node(page, "src/invoice").click();
  await expect(node(page, PATH)).toBeVisible();
}

test("ツリーの行の「⋯」はポインターを載せると出て、名前を変えると、ツリーの行とタブの名前と色分けが替わり、書きかけ・元に戻す履歴・カーソル・読んでいた位置が残る", async ({ page }) => {
  const { files } = await open(page);
  await openTree(page);
  await openList(page);
  await typeAtEnd(page, " // 書きかけ");
  // 履歴の後ろにカーソルだけを動かす
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Home");
  const cursor = panel(page).locator(".nd-editor-cursor");
  await expect(cursor).toHaveText(/^59:/);
  const at = await cursor.textContent();
  const scroller = panel(page).locator(".cm-scroller").first();
  const top = await scroller.evaluate((element) => element.scrollTop);
  expect(top).toBeGreaterThan(0);
  // TypeScript の色分けが付いている
  const coloured = panel(page).locator('[data-part="editor-code"] .cm-line span[class]');
  await expect(coloured.first()).toBeAttached();

  const button = rowMenu(page, PATH, "list.ts");
  await expect(button).toBeHidden();
  await node(page, PATH).hover();
  await button.click();
  const { violations } = await new AxeBuilder({ page }).include("#side").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
  await page.keyboard.press("Escape");
  await code(page).focus();
  await page.keyboard.press("F2");
  await field(page).fill("sorted");
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toHaveCount(0);

  await expect(node(page, "src/invoice/sorted")).toBeVisible();
  await expect(node(page, PATH)).toHaveCount(0);
  await expect(page.locator('.nd-panels [data-layout-tab="editor"]')).toContainText("sorted");
  await expect(panel(page).locator(".nd-editor-path")).toHaveText("src/invoice/sorted");
  await expect(code(page)).toHaveAttribute("aria-label", "src/invoice/sorted");
  // 拡張子の無い名前には、言語の色分けが無い
  await expect(coloured).toHaveCount(0);
  await expect(stateText(page)).toHaveText("保存していない変更");
  await expect(cursor).toHaveText(at!);
  expect(Math.abs((await scroller.evaluate((element) => element.scrollTop)) - top)).toBeLessThanOrEqual(1);
  expect([files.files.get("src/invoice/sorted"), files.files.has(PATH)]).toEqual([LIST, false]);

  await expect(code(page)).toBeFocused();
  await page.keyboard.press("Control+z");
  await expect(stateText(page)).toHaveText("保存済み");
  await page.keyboard.press("Control+y");
  await page.keyboard.press("Control+s");
  await expect(stateText(page)).toHaveText("保存済み");
  expect(files.files.get("src/invoice/sorted")).toBe(`${LIST} // 書きかけ`);
  await expect(page.locator('[data-part="editor-conflict"]')).toHaveCount(0);
});

test.describe("ポインターの無い 390 px の端末", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("行の「⋯」がいつも見え、44 px 以上の大きさで押せて、名前を変えられる", async ({ page }) => {
    const { files } = await open(page);
    await page.locator(".nd-band").getByRole("link", { name: "リポジトリ", exact: true }).tap();
    await node(page, "docs").tap();
    const button = rowMenu(page, "docs/design.md", "design.md");
    await expect(button).toBeVisible();
    const box = (await button.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    await button.tap();
    await node(page, "docs/design.md").getByRole("button", { name: "名前の変更" }).tap();
    await field(page).fill("plan.md");
    await dialog(page).getByRole("button", { name: "変更する" }).tap();
    await expect(node(page, "docs/plan.md")).toBeVisible();
    await expect(node(page, "docs/design.md")).toHaveCount(0);
    expect(files.files.has("docs/plan.md")).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
});
