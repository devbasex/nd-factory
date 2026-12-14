import { expect, test } from "@playwright/test";
import { smallTargets } from "./support/measure.ts";

// 幅ごとの枠の並べ方と、押せる要素の大きさの確認

const DUMMY = "http://localhost:4174";

for (const [width, narrow] of [
  [639, true],
  [640, false],
  [1024, false],
] as const) {
  test(`幅 ${width} px では、${narrow ? "一覧と画面を 1 つずつ出し、帯を出さない" : "左の列と画面を並べ、下端に帯を出す"}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${DUMMY}/approvals`);
    const items = page.locator("header [data-nav]:visible");
    await expect(page.locator("main h1")).toBeVisible();
    expect(await items.evaluateAll((all) => all.map((e) => e.getAttribute("data-nav")))).toEqual(narrow ? ["list", "home", "search", "approvals"] : ["home", "search", "approvals"]);
    const header = (await page.locator("header").first().boundingBox())!;
    expect([header.x, header.y, header.width]).toEqual([0, 0, width]);
    const side = page.locator(".nd-side");
    const bar = page.locator(".nd-bar");
    if (narrow) {
      await expect(side).toBeHidden();
      await expect(bar).toBeHidden();
      await page.locator('[data-nav="list"]').click();
      await expect(side).toBeVisible();
      return;
    }
    const [left, main, foot] = [(await side.boundingBox())!, (await page.locator("main").boundingBox())!, (await bar.boundingBox())!];
    expect(left.x).toBe(0);
    expect(main.x).toBeGreaterThanOrEqual(left.x + left.width);
    expect([foot.width, Math.round(foot.y + foot.height)]).toEqual([width, 800]);
    expect(Math.round(left.y + left.height)).toBeLessThanOrEqual(Math.round(foot.y));
  });
}

test("チームの切り替えとアカウント欄を開いても、押せる要素は下限の大きさ以上で、画面からはみ出さない", async ({ page }) => {
  await page.goto(`${DUMMY}/`);
  await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
  for (const menu of [".nd-teams", ".nd-account"]) {
    await page.locator(`${menu} > button`).click();
    const panel = page.locator(`${menu} .nd-menu-panel`);
    await expect(panel).toBeVisible();
    await expect(panel.getByText("acme-lab").first()).toBeVisible();
    expect(await smallTargets(page)).toEqual([]);
    const box = (await panel.boundingBox())!;
    const view = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(view.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  }
});

test("下限より小さいボタンは、大きさの確認が返す", async ({ page }) => {
  const min = page.viewportSize()!.width < 640 ? 44 : 32;
  await page.setContent(`<meta name="viewport" content="width=device-width"><button style="width:${min - 4}px;height:${min}px;padding:0">a</button><button style="width:${min}px;height:${min}px;padding:0">b</button>`);
  expect(await smallTargets(page)).toEqual([`BUTTON a ${min - 4}x${min}`]);
});

// 指で触れるものがある端末は、幅が広くても 44 px のままにする（タブレットと、タッチの付いた PC）
test.describe("指で触れる端末", () => {
  test.use({ hasTouch: true });
  test("押せる要素は、どの幅でも 44 px 以上", async ({ page }) => {
    await page.goto(`${DUMMY}/`);
    const button = page.locator(".nd-teams > button");
    await expect(button).toBeVisible();
    test.skip(!(await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches)), "このブラウザーは指の入力を真似できない");
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await smallTargets(page)).toEqual([]);
  });
});
