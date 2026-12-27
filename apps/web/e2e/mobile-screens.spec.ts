import { expect, test } from "@playwright/test";
import { MOBILE_SCREENS } from "./support/mobile-screens.ts";

// 主なページのスマートフォンの機種の枠でのスクリーンショットを、ライトとダークで前のスクリーンショットと比べる（#1273）。
// 文字の描き方は OS とフォントで変わるので、playwright.screens.config.ts で、前のスクリーンショットを撮ったのと同じ Playwright のイメージの中で打つ。
// スクリーンショットの更新の手順は docs/nd-factory/detail/ci-e2e.md の「スクリーンショットの比べ」にある

// コミットごとと NDF の更新ごとに変わる表示。場所を残したまま見えなくして撮る（設定のページのサービスのバージョンとコミットの番号・
// 下端の帯のバージョン・会話の状態の「詳しく」の NDF のバージョン）
const VARYING = '[data-part="service-version"], [data-fact="version"], [data-cell="ndf"] { visibility: hidden; }';

test.describe.configure({ mode: "parallel" });

for (const screen of MOBILE_SCREENS) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`${screen.name} のスクリーンショットが、${colorScheme === "light" ? "ライト" : "ダーク"}で前のスクリーンショットと同じ`, async ({ page }) => {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await screen.open(page);
      await page.addStyleTag({ content: VARYING });
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect(page).toHaveScreenshot(`${screen.name}-${colorScheme}.png`);
    });
  }
}
