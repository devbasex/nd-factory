import { expect, type Page, test } from "@playwright/test";
import { layoutFaults, smallTargets } from "./support/measure.ts";
import { MOBILE_SCREENS } from "./support/mobile-screens.ts";

// スマートフォンの機種の枠（playwright.config.ts の mobile）で、主な画面の崩れを一律に調べる（#1273）。
// 崩れは、文字の省略・画面の幅の外へのはみ出し・押せる要素の重なり・タッチの大きさ・留めた見出しと帯の透けを見る。
// スクリーンショットの比べは mobile-screens.spec.ts（playwright.screens.config.ts）にある

/** 明暗ごとに、上・本文の途中（留めた見出しの下を本文が流れる所）で崩れを集める */
async function collectFaults(page: Page): Promise<string[]> {
  const found: string[] = [];
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    for (const y of [0, 600]) {
      await page.evaluate((top) => window.scrollTo(0, top), y);
      found.push(...(await layoutFaults(page)).map((fault) => `${colorScheme}: ${fault}`), ...(await smallTargets(page)).map((target) => `${colorScheme}: 小さい: ${target}`));
    }
  }
  return [...new Set(found)];
}

test.describe.configure({ mode: "parallel" });

// 機種の幅（412 px）と、よくある狭い幅（360 px）で見る。どちらも isMobile と hasTouch のまま
const WIDTHS = [null, 360] as const;

/**
 * #1270 で持ち主がスマートフォンで見つけ、まだ直していない崩れ。この検査が今の画面で当てるので、ここに挙げて通す。
 * #1270 の直しで消えると、この検査が落ちるので、直した崩れをここから消す
 */
const KNOWN_1270: Readonly<Record<string, readonly string[]>> = {
  "会話と進捗の帯 360": ["light: 省略: BUTTON.nd-head-name nd-factory", "dark: 省略: BUTTON.nd-head-name nd-factory"],
};

for (const screen of MOBILE_SCREENS) {
  for (const width of WIDTHS) {
    const key = `${screen.name} ${width ?? "機種の幅"}`;
    test(`${key} は、文字の省略・はみ出し・重なり・小さい押せる要素・透けが無い`, async ({ page }) => {
      if (width !== null) await page.setViewportSize({ width, height: 780 });
      await screen.open(page);
      expect(await collectFaults(page)).toEqual(KNOWN_1270[key] ?? []);
    });
  }
}

test("崩れの検査は、省略・はみ出し・重なり・透けを見つけ、名指しした省略を除く", async ({ page }) => {
  await page.setContent(`<meta name="viewport" content="width=device-width">
    <style>button{width:48px;height:48px;padding:0} .cut{width:40px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}</style>
    <header style="position:fixed;top:0;left:0;width:100%;height:40px;background:rgba(255,255,255,0.5)"></header><p style="margin:0">下の本文</p>
    <h1 class="cut">nd-factory</h1><p class="ok cut">nd-factory</p>
    <div style="width:2000px">広い</div>
    <button>a</button><button style="position:relative;left:-24px">b</button>`);
  const faults = await layoutFaults(page, [".ok"]);
  expect(faults.some((f) => f.startsWith("省略: H1.cut"))).toBe(true);
  expect(faults.some((f) => f.startsWith("省略: P"))).toBe(false);
  expect(faults.some((f) => f.startsWith("はみ出し: DIV"))).toBe(true);
  expect(faults.some((f) => f.startsWith("重なり: BUTTON a と BUTTON b"))).toBe(true);
  expect(faults.some((f) => f.startsWith("透け: HEADER") && f.endsWith("下の本文"))).toBe(true);
});

test("崩れが無い画面では、崩れの検査は何も返さない", async ({ page }) => {
  await page.setContent(`<meta name="viewport" content="width=device-width">
    <header style="position:fixed;top:0;left:0;width:100%;height:48px;background:#fff"><button style="width:48px;height:48px">a</button></header>
    <main style="padding-top:48px"><h1>nd-factory</h1><p>本文</p><button style="width:48px;height:48px">b</button></main>`);
  expect(await layoutFaults(page)).toEqual([]);
});
