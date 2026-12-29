import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { smallTargets } from "./support/measure.ts";

// 検索・コマンド（docs/nd-factory/detail/web-ui.md の「検索・コマンド」）の、フォーカスとスクロールと配置だけを見る。
// 探し方と選んだ後の行き先は単体テスト（search-command・talk-app）、つながらないときは local-offline.spec.ts が見る

const DUMMY = "http://localhost:4174";
const A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const input = (page: Page) => page.getByRole("combobox", { name: "セッション・プロジェクト・設定・操作を探す" });
const selected = (page: Page) => page.getByRole("listbox", { name: "候補" }).getByRole("option", { selected: true });

test("ヘッダーの検索から開き、上下で移っても選んでいる行が見え、明暗で WCAG 2.2 AA の当たりが無い", async ({ page }) => {
  await page.goto(`${DUMMY}/?role=owner`);
  await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
  const button = page.getByRole("button", { name: "検索・コマンド" });
  await button.click();
  await expect(page.getByRole("dialog", { name: "検索・コマンド" })).toBeVisible();
  await expect(input(page)).toBeFocused();
  await expect(page.getByRole("listbox", { name: "候補" })).toBeVisible();
  await expect(page.getByRole("dialog").getByRole("status")).toContainText(/\d+ 件/);

  // 上下で移っても、フォーカスは入力欄のままで、入力欄が選んでいる行を指す
  for (const key of ["ArrowDown", "ArrowDown", "ArrowUp", "ArrowUp", "ArrowUp"]) {
    await page.keyboard.press(key);
    await expect(selected(page)).toHaveCount(1);
    expect(await input(page).getAttribute("aria-activedescendant")).toBe(await selected(page).getAttribute("id"));
    await expect(selected(page)).toBeInViewport();
  }
  await expect(input(page)).toBeFocused();

  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const { violations } = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), colorScheme).toEqual([]);
  }
  expect(await smallTargets(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
});
