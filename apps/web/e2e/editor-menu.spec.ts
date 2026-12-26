import { expect, type Page, test } from "@playwright/test";
import { ago, closeDialog, code, expectInside, LIST, listTab, menuButton, menuItem, open, openList, openMenu, panel, stateText, tree, typeAtEnd, writes } from "./support/editor-session.ts";

// ファイルのタブのメニュー（#2673。docs/nd-factory/editor-tabs.md の「メニュー」）。
// 「ファイル」「編集」「検索」の各項目の動き・押せない項目と理由・狭いエディターと 390 px で 1 つにまとまること・下の帯の「保存」を見る。
// 貼り付けを断られたときの知らせは、WebKit と Firefox の枠の editor-paste-denied.spec.ts が見る

const PATH = "src/invoice/list.ts";
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
const field = (page: Page) => panel(page).locator(".cm-search input[name=search]");
const reasons = (page: Page) => panel(page).locator('.nd-menu-panel:visible [data-part="menu-reason"]');
/** メニューを開いて項目を選ぶ */
async function choose(page: Page, menu: string, item: string): Promise<void> {
  await openMenu(page, menu);
  await menuItem(page, item).click();
}
/** 開いているメニューの項目と、それぞれの押せるか */
const itemStates = (page: Page) => panel(page).locator(".nd-menu-panel:visible .nd-menu-item").evaluateAll((items) => items.map((item) => `${item.querySelector(".nd-menu-name")!.textContent}${item.getAttribute("aria-disabled") === "true" ? " ×" : ""}`));

test.beforeEach(async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
});

/** 編集の 6 つと、ファイルの中の検索と、保存を、メニューから順に使う。menus は項目のあるメニューの名前 */
async function useEveryItem(page: Page, menus: { file: string; edit: string; search: string }): Promise<void> {
  await typeAtEnd(page, " // 追記");
  await choose(page, menus.edit, "元に戻す");
  await expect(code(page)).not.toContainText("// 追記");
  await choose(page, menus.edit, "やり直す");
  await expect(code(page)).toContainText("// 追記");
  await choose(page, menus.edit, "すべて選択");
  await choose(page, menus.edit, "コピー");
  await expect.poll(() => clipboard(page)).toBe(`${LIST} // 追記`);
  await choose(page, menus.edit, "切り取り");
  await expect(code(page)).toHaveText("");
  await choose(page, menus.edit, "貼り付け");
  await expect(code(page)).toContainText("// 追記");
  // 選んだ後は、フォーカスが本文にある
  await expect(code(page)).toBeFocused();
  await choose(page, menus.file, "保存");
  await expect(stateText(page)).toHaveText("保存済み");
  await choose(page, menus.search, "ファイルの中の検索と置換");
  await expect(field(page)).toBeFocused();
}

const WIDE = { file: "ファイル", edit: "編集", search: "検索" };
const ONE = { file: "メニュー", edit: "メニュー", search: "メニュー" };
const ALL_ITEMS = ["保存", "パスのコピー", "閉じる", "元に戻す", "やり直す", "切り取り", "コピー", "貼り付け", "すべて選択", "ファイルの中の検索と置換", "作業場所の検索"];

test("メニューから、保存・元に戻す・やり直す・切り取り・コピー・貼り付け・すべて選択・検索ができる", async ({ page }) => {
  const { files } = await open(page);
  await openList(page);
  await expect(menuButton(page, "メニュー")).toBeHidden();
  await useEveryItem(page, WIDE);
  expect(writes(files).map((write) => (write.op === "write" ? write.content : null))).toEqual([`${LIST} // 追記`]);
  await expectInside(page);
});

test("選んでいなければ、コピーと切り取りはカーソルのある行を写し、書けなければ本文を消さずに知らせる", async ({ page }) => {
  await open(page);
  await openList(page);
  const line = '  return rows.sort(byNewest); // "newest"';
  await choose(page, "編集", "コピー");
  await expect.poll(() => clipboard(page)).toBe(line);
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new DOMException("denied", "NotAllowedError"));
  });
  await choose(page, "編集", "切り取り");
  await expect(panel(page).locator('[data-part="editor-clipboard"]')).toContainText("切り取らずに残しました");
  await expect(code(page)).toContainText(line);
  await expect(stateText(page)).toHaveText("保存済み");
});

test("AI の作業中は、書き換える項目を残したまま押せず、理由を 1 回だけ出す。コピー・すべて選択・検索は使え、置換は押せない", async ({ page }) => {
  const { world } = await open(page);
  await openList(page);
  await typeAtEnd(page, " // 書きかけ");
  // 検索の欄を開いたまま作業中になっても、置換は押せない
  await choose(page, "検索", "ファイルの中の検索と置換");
  const replacing = panel(page).locator(".cm-search :is([name=replace], [name=replaceAll])");
  await expect(replacing).toHaveCount(3);
  world.session = { ...world.session, state: { kind: "working", at: ago(0), since: ago(5) } };
  await expect(panel(page).locator('[data-part="editor-readonly"]')).toBeVisible({ timeout: 15_000 });
  for (const control of await replacing.all()) await expect(control).toBeDisabled();

  await openMenu(page, "ファイル");
  expect(await itemStates(page)).toEqual(["保存 ×", "パスのコピー", "閉じる"]);
  await expect(reasons(page)).toHaveText(["Claude が作業中です。終わると編集できます"]);
  await openMenu(page, "編集");
  expect(await itemStates(page)).toEqual(["元に戻す ×", "やり直す ×", "切り取り ×", "コピー", "貼り付け ×", "すべて選択"]);
  await expect(reasons(page)).toHaveText(["Claude が作業中です。終わると編集できます"]);
  for (const name of ["元に戻す", "やり直す", "切り取り", "貼り付け"]) await expect(menuItem(page, name)).toHaveAccessibleDescription("Claude が作業中です。終わると編集できます");
  await menuItem(page, "すべて選択").click();
  await choose(page, "編集", "コピー");
  await expect.poll(() => clipboard(page)).toBe(`${LIST} // 書きかけ`);
  // 読むだけの間に開いた検索の欄には、置換が無い
  await field(page).press("Escape");
  await choose(page, "検索", "ファイルの中の検索と置換");
  await expect(field(page)).toBeFocused();
  await expect(replacing).toHaveCount(0);
});

test("変更が無い・AI の変更とぶつかった・差分を見ている間は、押せない項目に理由を出す。戻すものが無いだけなら理由を出さない", async ({ page }) => {
  const { files } = await open(page);
  await openList(page);
  await openMenu(page, "ファイル");
  expect(await itemStates(page)).toEqual(["保存 ×", "パスのコピー", "閉じる"]);
  await expect(reasons(page)).toHaveText(["保存していない変更はありません"]);
  await openMenu(page, "編集");
  expect(await itemStates(page)).toEqual(["元に戻す ×", "やり直す ×", "切り取り", "コピー", "貼り付け", "すべて選択"]);
  await expect(reasons(page)).toHaveCount(0);
  await page.keyboard.press("Escape");

  await typeAtEnd(page, " // 書きかけ");
  await expect.poll(() => files.requests.some((request) => request.op === "watch")).toBe(true);
  await files.change(PATH, `${LIST}\n// AI の変更`);
  await expect(panel(page).getByRole("alert")).toBeVisible();
  await openMenu(page, "ファイル");
  await expect(reasons(page)).toContainText(["どちらを残すか"]);
  await expect(menuItem(page, "保存")).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");

  await panel(page).getByRole("button", { name: "差分を見る" }).click();
  await openMenu(page, "編集");
  expect(await itemStates(page)).toEqual(["元に戻す ×", "やり直す ×", "切り取り ×", "コピー ×", "貼り付け ×", "すべて選択 ×"]);
  await expect(reasons(page)).toHaveText(["差分を見ている間は使えません"]);
  await openMenu(page, "検索");
  expect(await itemStates(page)).toEqual(["ファイルの中の検索と置換 ×", "作業場所の検索"]);
  await expect(reasons(page)).toHaveText(["差分を見ている間は使えません"]);
});

test("パスのコピーは作業場所からの場所を写し、閉じるは変更があるときだけ聞き、作業場所の検索は名前の欄へ移る。名前の変更は出ない", async ({ page }) => {
  await open(page);
  await openList(page);
  await openMenu(page, "ファイル");
  await expect(panel(page).getByRole("button", { name: "名前の変更" })).toHaveCount(0);
  await menuItem(page, "パスのコピー").click();
  await expect(menuItem(page, "コピーしました")).toBeVisible();
  expect(await clipboard(page)).toBe(PATH);

  await choose(page, "検索", "作業場所の検索");
  await expect(page.getByRole("searchbox", { name: "ファイルの名前" })).toBeFocused();

  await typeAtEnd(page, " // 書きかけ");
  await choose(page, "ファイル", "閉じる");
  await closeDialog(page).getByRole("button", { name: "やめる" }).click();
  await expect(code(page)).toContainText("// 書きかけ");
  await choose(page, "編集", "元に戻す");
  await expect(stateText(page)).toHaveText("保存済み");
  await choose(page, "ファイル", "閉じる");
  await expect(listTab(page)).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("下の帯の「保存」は、メニューの「保存」と同じく、変更があるときだけ押せて、書く", async ({ page }) => {
  const { files } = await open(page);
  await openList(page);
  const save = panel(page).locator('[data-part="editor-status"]').getByRole("button", { name: "保存", exact: true });
  await expect(save).toBeDisabled();
  await typeAtEnd(page, " // 一");
  await save.click();
  await expect(stateText(page)).toHaveText("保存済み");
  await typeAtEnd(page, " // 二");
  await choose(page, "ファイル", "保存");
  await expect(stateText(page)).toHaveText("保存済み");
  expect(writes(files).map((write) => (write.op === "write" ? write.content : null))).toEqual([`${LIST} // 一`, `${LIST} // 一 // 二`]);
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
  expect((await itemStates(page)).map((item) => item.replace(" ×", ""))).toEqual(ALL_ITEMS);
  await expectInside(page);
  await page.keyboard.press("Escape");
  await useEveryItem(page, ONE);
});

test.describe("390 px", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("題の行の「⋯」1 つから同じ項目を使え、押す所は 44 px 以上ある。作業場所の検索は検索のページの名前の欄へ移り、戻るとファイルに戻る", async ({ page }) => {
    await open(page);
    await openList(page);
    await expect(panel(page).locator('[data-part="editor-menu"]')).toHaveCount(0);
    await openMenu(page, "メニュー");
    expect((await itemStates(page)).map((item) => item.replace(" ×", ""))).toEqual(ALL_ITEMS);
    for (const button of [menuButton(page, "メニュー"), ...(await panel(page).locator(".nd-menu-panel:visible button").all())]) {
      const box = (await button.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    await page.keyboard.press("Escape");
    await useEveryItem(page, ONE);

    await choose(page, "メニュー", "作業場所の検索");
    await expect(page.getByRole("searchbox", { name: "ファイルの名前" })).toBeFocused();
    await page.goBack();
    await expect(code(page)).toContainText("// 追記");
    await choose(page, "メニュー", "閉じる");
    await expect(tree(page)).toBeVisible();
  });
});
