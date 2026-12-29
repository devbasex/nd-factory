import { expect, type Page, test } from "@playwright/test";
import { oddChoices, smallTargets } from "./support/measure.ts";
import { paneled } from "./support/panel.ts";

// チェックボックスとラジオボタンの見た目（#928）。印は文字に合わせた大きさにし、押せる範囲だけを下限の大きさに保つ。
// ほかのページの分は、そのページの操作を確かめる spec が oddChoices で測る

const DUMMY = "http://localhost:4174";
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const PROJECTS_NEW = `${DUMMY}/projects?team=team_01935b4e-7c2a-7d10-8f3e-00000000a001&new=1`;
const machine = (item: string) => `${DUMMY}/me/machines?machine=${MACHINE}&item=${item}`;

const markOf = (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((e) => {
      const { backgroundColor, borderTopColor, opacity } = getComputedStyle(e, "::before");
      return { backgroundColor, borderTopColor, opacity };
    });

test("「所有PC」のチェックボックスは、狭い幅でも広い幅でも、印を文字に合わせ、押せる範囲を保つ", async ({ page }) => {
  for (const [item, part] of [["teams", "machine-teams"], ["environment", "auto-update"]] as const) {
    await page.goto(machine(item));
    const section = page.locator(`[data-part="${part}"]`);
    const checkbox = section.getByRole("checkbox").first();
    await expect(checkbox).toBeVisible();
    if (item === "teams") await expect(section.locator("ul")).toHaveCSS("list-style-type", "none");
    for (const width of [360, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      // パネルの配置で描く幅との間を移ると、ページの描き先を付け直す。付け直す途中の、チェックボックスがまだ無いページを測らない
      await expect(page.locator(".nd-panels")).toHaveCount(paneled({ width }) ? 1 : 0);
      await expect(checkbox).toBeVisible();
      const at = `${part} ${width}px`;
      expect(await oddChoices(page), at).toEqual([]);
      expect(await smallTargets(page), at).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), at).toBe(true);
    }
  }
});

test("選択中・押せない状態・フォーカスを、強制カラーの有無のどちらでも見分けられる", async ({ page }) => {
  await page.goto(PROJECTS_NEW);
  const radio = page.locator('[data-candidate="acme/ui"] input[type="radio"]');
  await radio.check();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(radio).toBeFocused();
  for (const forcedColors of ["none", "active"] as const) {
    await page.emulateMedia({ forcedColors });
    expect(await oddChoices(page), forcedColors).toEqual([]);
    const [on, off, disabled] = [await markOf(page, "main input[type=radio]:checked"), await markOf(page, "main input[type=radio]:enabled:not(:checked)"), await markOf(page, "main input[type=radio]:disabled")];
    expect(on.backgroundColor, forcedColors).not.toBe(off.backgroundColor);
    expect(on.borderTopColor, forcedColors).not.toBe(off.borderTopColor);
    expect(Number(disabled.opacity), forcedColors).toBeLessThan(Number(off.opacity));
    await expect(radio, forcedColors).toHaveCSS("outline-style", "solid");
  }
});
