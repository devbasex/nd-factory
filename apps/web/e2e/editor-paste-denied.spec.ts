import { expect, test } from "@playwright/test";
import { code, LINE_42, open, openList, openMenu, menuItem, panel } from "./support/editor-session.ts";

// メニューの「貼り付け」をブラウザーが断ったとき（#2673）。WebKit と Firefox の枠だけで打つ（playwright.config.ts の OTHER_BROWSER_SPECS）。
// 自動で動かすブラウザーは許しを聞く面を出さないので、断る答えだけを差し替える

test("貼り付けを断られたら、キーで貼り付けるよう知らせ、そのままキーで貼り付けられる", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, "readText", { value: () => Promise.reject(new DOMException("denied", "NotAllowedError")) });
  });
  await open(page);
  await openList(page);
  // カーソルのある行（42 行目）を、キーで写しておく
  await code(page).focus();
  await page.keyboard.press("ControlOrMeta+c");
  await openMenu(page, "編集");
  await menuItem(page, "貼り付け").click();
  const notice = panel(page).locator('[data-part="editor-clipboard"]');
  await expect(notice).toHaveText(/ブラウザーが貼り付けを許可していません。(Ctrl|⌘) V で貼り付けてください/);
  await expect(code(page)).toBeFocused();
  await page.keyboard.press("ControlOrMeta+v");
  await expect(code(page).locator(".cm-line", { hasText: LINE_42 })).toHaveCount(2);
  await expect(notice).toHaveCount(0);
});
