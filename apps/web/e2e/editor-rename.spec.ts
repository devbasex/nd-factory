import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { code, LIST, menuItem, open, openList, openMenu, panel, stateText, tree, typeAtEnd } from "./support/editor-session.ts";

// ファイルの名前の変更（#2760。docs/nd-factory/editor-tabs.md の「名前の変更」）。
// 3 つの入口・ツリーとタブの名前が替わること・書きかけと元に戻す履歴とカーソルが残ること・ポインターの無い端末の幅の行の「⋯」を見る。
// 断る名前・送る順・接続が切れたときは test/editor-open-files.test.tsx と test/editor-rename.test.tsx が見る

const PATH = "src/invoice/list.ts";
const dialog = (page: Page) => page.getByRole("dialog", { name: "名前の変更" });
const field = (page: Page) => dialog(page).getByRole("textbox", { name: "新しい名前" });
const node = (page: Page, path: string) => tree(page).locator(`[data-file="${path}"]`);
const rowMenu = (page: Page, path: string, name: string) => node(page, path).getByRole("button", { name: `${name} の操作` });
const picked = (page: Page) => field(page).evaluate((input) => (input instanceof HTMLInputElement ? [input.value, input.value.slice(input.selectionStart!, input.selectionEnd!)] : []));
const renames = (files: Awaited<ReturnType<typeof open>>["files"]) => files.requests.filter((request) => request.op === "rename");

/** ダイアログに、今の名前が入り、拡張子の前までを選んでいる。閉じる */
async function expectDialog(page: Page, name: string, stem: string): Promise<void> {
  await expect(field(page)).toBeFocused();
  expect(await picked(page)).toEqual([name, stem]);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
}

async function openTree(page: Page): Promise<void> {
  await page.getByRole("toolbar", { name: "アクティビティバー" }).getByRole("button", { name: "リポジトリ", exact: true }).click();
  await node(page, "src").click();
  await node(page, "src/invoice").click();
  await expect(node(page, PATH)).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
});

test("メニュー・エディターの F2・ツリーの F2・行の「⋯」から同じダイアログが開き、行の「⋯」のパスのコピーは作業場所からの場所を写す", async ({ page }) => {
  const { files } = await open(page);
  await openTree(page);
  await openList(page);
  await openMenu(page, "ファイル");
  await menuItem(page, "名前の変更").click();
  await expectDialog(page, "list.ts", "list");
  await code(page).click();
  await page.keyboard.press("F2");
  await expectDialog(page, "list.ts", "list");
  await expect(code(page)).toBeFocused();

  // 「⋯」は、ポインターを載せるまで見えない
  await expect(rowMenu(page, "src/env.ts", "env.ts")).toBeHidden();
  await node(page, "src/env.ts").hover();
  await rowMenu(page, "src/env.ts", "env.ts").click();
  await node(page, "src/env.ts").getByRole("button", { name: "パスのコピー" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("src/env.ts");
  const { violations } = await new AxeBuilder({ page }).include("#side").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
  await node(page, "src/env.ts").getByRole("button", { name: "名前の変更" }).click();
  await expectDialog(page, "env.ts", "env");
  // 「⋯」を押しても、そのファイルは開かない
  expect(files.requests.some((request) => request.op === "read" && request.path === "src/env.ts")).toBe(false);

  // 矢印キーで選んだ行の F2
  await node(page, "src/env.ts").focus();
  await page.keyboard.press("ArrowUp");
  await expect(node(page, PATH)).toBeFocused();
  await page.keyboard.press("F2");
  await expectDialog(page, "list.ts", "list");
  expect(renames(files)).toEqual([]);
});

test("名前を変えると、ツリーの行とタブの名前と色分けが替わり、書きかけ・元に戻す履歴・カーソル・読んでいた位置が残る", async ({ page }) => {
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

  await page.keyboard.press("F2");
  await page.keyboard.type("sorted");
  await page.keyboard.press("End");
  for (let i = 0; i < 3; i += 1) await page.keyboard.press("Backspace");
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

test("ツリーから名前を変えると、フォーカスは新しい行に移る。同じ名前があれば閉じずに理由を出す", async ({ page }) => {
  const { files } = await open(page);
  await openTree(page);
  await node(page, PATH).focus();
  await page.keyboard.press("F2");
  files.files.set("src/invoice/new.ts", "x");
  await field(page).fill("new.ts");
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toContainText("同じ名前のファイルかフォルダーがあります");
  await field(page).fill("other.ts");
  await dialog(page).getByRole("button", { name: "変更する" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(node(page, "src/invoice/other.ts")).toBeFocused();
  expect(renames(files)).toHaveLength(2);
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
