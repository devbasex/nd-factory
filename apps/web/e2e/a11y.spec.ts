import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { ROUTES } from "../src/routes/route-table.ts";
import { comboUrl, resetDevice, SCENARIOS, settled } from "./support/combos.ts";
import { smallTargets } from "./support/measure.ts";

// アクセシビリティの検査。1 本のルートごとに 1 つのテストにし、connection を付けない scenario の描画に、desktop の枠で掛ける。
// slow は読み終えると normal と同じ描画になるので掛けない（読み込み中から normal への移りは matrix.spec.ts が見る）。
// 幅ごとの押せる要素の大きさは routes.spec.ts が見る。
// wcag22aa は WCAG 2.2 で足された AA の規則だけを選ぶので、前の版から続く A・AA の規則のタグも一緒に指定する

const A11Y_SCENARIOS = SCENARIOS.filter((scenario) => scenario !== "slow");
const A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

// 各テストは始めに端末のデータを消し、ほかのテストに依存しないので、ワーカーに分けて配る
test.describe.configure({ mode: "parallel" });

for (const route of ROUTES) {
  test(`${route.id} ${route.path} は scenario の ${A11Y_SCENARIOS.length} 値と明暗で WCAG 2.2 AA の当たりが無く、押せる要素は下限の大きさ以上`, async ({ page }) => {
    test.setTimeout(90_000);
    for (const scenario of A11Y_SCENARIOS) {
      const url = comboUrl(route, scenario);
      await test.step(url, async () => {
        await resetDevice(page);
        await page.goto(url);
        await expect(page.getByRole("heading", { level: 1 }), url).toBeVisible();
        await settled(page, url);
        // 文字と背景の対比は、明暗の両方で見る（#616 の受け入れ条件 4）
        for (const colorScheme of ["light", "dark"] as const) {
          // 配色を替えた直後の、色が移る途中の値を測らない
          await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
          const { violations } = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
          expect(
            violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
            `${colorScheme} ${url}`,
          ).toEqual([]);
        }
        expect(await smallTargets(page), url).toEqual([]);
      });
    }
  });
}
