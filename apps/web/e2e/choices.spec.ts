import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { oddChoices, smallTargets } from "./support/measure.ts";

// チェックボックスとラジオボタンの見た目（#928）。印は文字に合わせた大きさにし、押せる範囲だけを下限の大きさに保つ。
// ほかのページの分は、そのページの操作を確かめる spec が oddChoices で測る

const DUMMY = "http://localhost:4174";
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const PROJECTS_NEW = `${DUMMY}/t/team_01935b4e-7c2a-7d10-8f3e-00000000a001?item=projects&new=1`;
const machine = (item: string) => `${DUMMY}/me/machines?machine=${MACHINE}&item=${item}`;

const markOf = (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((e) => {
      const { backgroundColor, borderTopColor, opacity } = getComputedStyle(e, "::before");
      return { backgroundColor, borderTopColor, opacity };
    });

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

for (const width of [360, 1440]) {
  for (const [item, part] of [["teams", "machine-teams"], ["environment", "auto-update"]] as const) {
    test(`幅 ${width} px の「所有PC」の ${part} は、印を文字に合わせ、押せる範囲を保つ`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(machine(item));
      const section = page.locator(`[data-part="${part}"]`);
      await expect(section.getByRole("checkbox").first()).toBeVisible();
      expect(await oddChoices(page)).toEqual([]);
      expect(await smallTargets(page)).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      if (item === "teams") await expect(section.locator("ul")).toHaveCSS("list-style-type", "none");
      await section.screenshot({ path: testInfo.outputPath(`${part}.png`) });
    });
  }
}

for (const forcedColors of ["none", "active"] as const) {
  test(`選択中・押せない状態・フォーカスを見分けられる（forced-colors: ${forcedColors}）`, async ({ page }, testInfo) => {
    await page.emulateMedia({ forcedColors });
    await page.goto(PROJECTS_NEW);
    const radio = page.locator('[data-candidate="acme/ui"] input[type="radio"]');
    await radio.check();
    expect(await oddChoices(page)).toEqual([]);
    const [on, off, disabled] = [await markOf(page, "main input[type=radio]:checked"), await markOf(page, "main input[type=radio]:enabled:not(:checked)"), await markOf(page, "main input[type=radio]:disabled")];
    expect(on.backgroundColor).not.toBe(off.backgroundColor);
    expect(on.borderTopColor).not.toBe(off.borderTopColor);
    expect(Number(disabled.opacity)).toBeLessThan(Number(off.opacity));
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(radio).toBeFocused();
    await expect(radio).toHaveCSS("outline-style", "solid");
    await page.locator('[data-section="repositories"]').screenshot({ path: testInfo.outputPath("choices.png") });
  });
}
