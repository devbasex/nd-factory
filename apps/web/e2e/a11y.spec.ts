import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { ROUTES } from "../src/routes/route-table.ts";
import { comboUrl, type Scenario, settled } from "./support/combos.ts";
import { smallTargets } from "./support/measure.ts";

// アクセシビリティの検査。1 本のルートごとに 1 つのテストにし、読み出しの結果ごとの描画に、desktop の枠で掛ける。
// slow は読み終えると normal と同じ描画になるので掛けない（読み込み中から中身への移りは、単体テストの apps/web/test/all-pages.test.tsx が見る）。
// 幅ごとの押せる要素の大きさは routes.spec.ts が見る。
// wcag22aa は WCAG 2.2 で足された AA の規則だけを選ぶので、前の版から続く A・AA の規則のタグも一緒に指定する

// normal を最後に開く。中身の写しが端末に残るのは normal だけなので、組ごとに端末のデータを消さなくてよい
const A11Y_SCENARIOS: readonly Scenario[] = ["error", "notFound", "empty", "normal"];
const A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

// 既定の形は検査ごとに空のページを 1 枚開いてまとめるので、開いているページの中で終える形にする。
// この形はオリジンの違う iframe の中を見ないので、開くページに iframe が無いことを先に確かめる
const axeOf = (page: Page) => new AxeBuilder({ page }).setLegacyMode();
const violationsOf = async (axe: AxeBuilder) => (await axe.analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);

// 各テストはほかのテストに依存しないので、ワーカーに分けて配る
test.describe.configure({ mode: "parallel" });

for (const route of ROUTES) {
  test(`${route.id} ${route.path} は scenario の ${A11Y_SCENARIOS.length} 値と明暗で WCAG 2.2 AA の当たりが無く、押せる要素は下限の大きさ以上`, async ({ page }) => {
    test.setTimeout(90_000);
    for (const scenario of A11Y_SCENARIOS) {
      const url = comboUrl(route, scenario);
      await test.step(url, async () => {
        await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
        await page.goto(url);
        await expect(page.getByRole("heading", { level: 1 }), url).toBeVisible();
        await settled(page, url);
        expect(page.frames(), url).toHaveLength(1);
        expect(await violationsOf(axeOf(page).withTags(A11Y_TAGS)), `light ${url}`).toEqual([]);
        expect(await smallTargets(page), url).toEqual([]);
        // 配色で変わるのは文字と背景の対比だけなので、暗い配色では対比の規則だけを掛ける（#616 の受け入れ条件 4）
        await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
        expect(await violationsOf(axeOf(page).withRules(["color-contrast"])), `dark ${url}`).toEqual([]);
      });
    }
  });
}
