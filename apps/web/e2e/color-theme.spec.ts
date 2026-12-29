import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { resetDevice, settled } from "./support/combos.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// 配色テーマ（#1586、docs/nd-factory/detail/color-themes.md）の、本物のブラウザーが計算する色と、最初の描画。
// 欄の中身・保存・失敗・2 つの欄のそろいと、mermaid の図の明暗は test/color-theme.test.tsx が見る

// 地の色（tokens.json・tokens.dark.json・themes/*.json の color.ground）
const GROUND = {
  light: "rgb(250, 249, 245)",
  dark: "rgb(38, 38, 36)",
  "light-modern": "rgb(255, 255, 255)",
  "quiet-light": "rgb(245, 245, 245)",
  "solarized-light": "rgb(253, 246, 227)",
  "dark-modern": "rgb(31, 31, 31)",
  monokai: "rgb(39, 40, 34)",
  "solarized-dark": "rgb(0, 43, 54)",
} as const;
const THEMES = ["light-modern", "quiet-light", "solarized-light", "dark-modern", "monokai", "solarized-dark"] as const;
const DARK: ReadonlySet<string> = new Set(["dark-modern", "monokai", "solarized-dark"]);
const DUMMY = "http://localhost:4174";

const ground = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
const settingsField = (page: Page) => page.locator('main [data-part="profile"]').getByRole("combobox", { name: "配色テーマ", exact: true });

/** 文字と地の対比が WCAG 2.2 AA を満たす。テーマで変わるのは色だけなので、ほかの規則は全ページの検査（a11y.spec.ts）に任せる */
async function expectReadable(page: Page, message: string): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).withRules(["color-contrast"]).analyze();
  expect(violations.flatMap((v) => v.nodes.map((n) => n.target.join(" "))), message).toEqual([]);
}

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test("選んでいなければ OS の明暗に合い、テーマを選んでいれば OS によらずそのテーマの色で出て、最初のページでも設定でも文字の対比が AA を満たす", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto(`${DUMMY}/me?item=profile`);
  await expect(settingsField(page)).toBeVisible();
  await settled(page, "/me");
  expect(await ground(page)).toBe(GROUND.dark);
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await expect.poll(() => ground(page)).toBe(GROUND.light);
  for (const path of ["/me?item=profile", "/"]) {
    if (path === "/") await page.goto(`${DUMMY}/`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await settled(page, path);
    for (const theme of THEMES) {
      // 選ぶと <html> の data-theme が変わる（test/color-theme.test.tsx）。テーマごとにページを開き直さず、属性だけを替えて色を見る
      await page.evaluate((chosen) => document.documentElement.setAttribute("data-theme", chosen), theme);
      await expect.poll(() => ground(page), `${path} ${theme}`).toBe(GROUND[theme]);
      // 書式の部品も、テーマの明暗に合わせる
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(DARK.has(theme) ? "dark" : "light");
      await expectReadable(page, `${path} ${theme}`);
    }
  }
});

test("開いた直後の最初の描画から、選んだテーマの色で出る（別のテーマの色が一瞬も出ない）", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true, answer: (op) => (op === "users.get" ? { status: 200, json: [{ ok: true, item: { ...SELF, color_theme: "monokai" } }] } : undefined) });
  await signIn(page, "/me?item=profile");
  await expect(settingsField(page)).toHaveValue("monokai");
  // フロントの束ねを読む前（最初の描画のフレーム）の地の色を控える
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __grounds: string[] }).__grounds = seen;
    const record = () => {
      if (document.body !== null) seen.push(getComputedStyle(document.body).backgroundColor);
    };
    new MutationObserver(record).observe(document, { childList: true, subtree: true });
    requestAnimationFrame(record);
  });
  await page.reload();
  await expect(settingsField(page)).toHaveValue("monokai");
  const grounds = await page.evaluate(() => (window as unknown as { __grounds: string[] }).__grounds);
  expect(grounds.length).toBeGreaterThan(0);
  expect(new Set(grounds)).toEqual(new Set([GROUND.monokai]));
});
