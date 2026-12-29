import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { serveLocal } from "./support/local-server.ts";
import { oddChoices, overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { secretRowsWorld } from "./support/secrets-world.ts";

// シークレットの一覧・詳細・値の入れ替えの配置（docs/nd-factory/secrets-page.md の「ページの形」）。値の入れ替え・すぐ保存・「元に戻す」・
// つながらないときは、apps/web/test/secrets-screen.test.tsx が見る。値は作り物だけを使う

const KEY = "OPENAI_API_KEY";
const LONG = `ACME_${"LONG_NAME_".repeat(12)}`;

/** 4 件のうち 1 件を長い名前にして、英語で開く */
async function open(page: Page) {
  const server = secretRowsWorld({ locale: "en" });
  server.rows[3]!["name"] = LONG;
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, server.world);
  await signIn(page, "/me?item=secrets");
  await expect(area(page).locator("[data-secret]")).toHaveCount(server.rows.length);
  return server;
}

const area = (page: Page) => page.locator('main [data-part="secrets"]');
const head = (page: Page) => area(page).locator(`[data-secret="${KEY}"] [data-open]`);
const part = (page: Page, name: string) => area(page).locator(`[data-save-part="${name}"]`);
const box = (page: Page, name: string) => area(page).getByRole("checkbox", { name, exact: true });

// 幅はテストの中で変える。文の長い英語と、暗い配色で見る（日本語と明るい配色は、全ページを開く a11y.spec.ts と routes.spec.ts が見る）
test("1280・800・390 px で、一覧・詳細・値の欄・結果・失敗・長い名前が崩れない", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  const server = await open(page);
  const fits = async (scene: string, widths = [1280, 390]) => {
    for (const width of widths) {
      await page.setViewportSize({ width, height: 844 });
      const at = `${scene} ${width}`;
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), at).toBe(true);
      expect(await area(page).evaluate((e) => [...e.querySelectorAll("*")].filter((one) => one.checkVisibility() && one.getBoundingClientRect().right > e.getBoundingClientRect().right + 1).map((one) => one.outerHTML.slice(0, 80))), at).toEqual([]);
      expect(await smallTargets(page), at).toEqual([]);
      expect(await overflowingLabels(page), at).toEqual([]);
      // 一覧だけの場面には、チェックボックスが無い
      if (scene !== "一覧") expect(await oddChoices(page), at).toEqual([]);
    }
    expect((await new AxeBuilder({ page }).include('[data-part="secrets"]').analyze()).violations, scene).toEqual([]);
  };
  await expect(area(page)).toContainText("No purpose yet");
  await expect(area(page).locator(`[data-secret="${LONG}"]`)).toBeVisible();
  await fits("一覧");
  await head(page).click();
  await box(page, "acme-api").click();
  await expect(part(page, "projects").getByRole("status")).toContainText("Now passed to acme-api");
  await fits("詳細と結果");
  server.refuse.push({ status: 403, reason: "forbidden" });
  await box(page, "acme-docs").click();
  await expect(part(page, "projects").getByRole("alert")).toBeVisible();
  await area(page).locator('[data-edit="value"]').click();
  await area(page).locator("[data-save-field] summary").click();
  await fits("値の欄", [1280, 800, 390]);
});
