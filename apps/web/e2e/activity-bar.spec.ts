import { expect, test } from "@playwright/test";

// アクティビティバーとサイドバーの中身（docs/nd-factory/panel-layout.md の「アクティビティバーとサイドバー」、#2128・#2129・#2088）。
// 中身がペインの上端から始まることと、下端の帯の名前が収まることを見る。中身の切り替えと開閉は test/panels-app.test.tsx と test/side-pane.test.tsx、幅の並べ方は side-pane.spec.ts、
// ツリーと文書の一覧のアクセシビリティは side-files.spec.ts と document-list.spec.ts が見る

const DUMMY = "http://localhost:4174";

test("どの中身でも、サイドバーにタブの列・「×」・「⋯」が見えず、中身がペインの上端から始まり、幅は変わらない", async ({ page }) => {
  test.skip(page.viewportSize()!.width !== 1280, "PC の幅だけで見る");
  await page.goto(`${DUMMY}/`);
  await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
  const region = page.locator('.dv-groupview:has([data-layout-panel="side"])');
  const side = page.locator("#side");
  const boxOf = async (selector: string) => (await page.locator(selector).boundingBox())!;
  const { width } = await boxOf("#side");
  const icons = page.locator(".nd-activity-bar button[aria-pressed]");
  await expect(icons).toHaveCount(5);
  for (const [i, icon] of (await icons.all()).entries()) {
    if (i > 0) await icon.click();
    await expect(icon).toHaveAttribute("aria-pressed", "true");
    await expect(side).toBeVisible();
    await expect(region.locator(".dv-tabs-and-actions-container, .dv-tab, .dv-default-tab-action, .nd-layout-menu").filter({ visible: true }), `${i}`).toHaveCount(0);
    const [header, pane, body] = [await boxOf(".nd-header"), (await region.boundingBox())!, await boxOf("#side")];
    expect([pane.y, body.y, body.height, body.width], `${i}`).toEqual([header.y + header.height, pane.y, pane.height, width]);
  }
  // 会話のペインのタブの列は残る
  await expect(page.locator(".nd-panels .dv-tabs-and-actions-container").filter({ visible: true })).toHaveCount(1);
});

// 日本語の名前は mobile-layout.spec.ts が見る
test.describe("英語", () => {
  test.use({ locale: "en-US" });

  test("スマートフォンの幅では、下端の帯の名前がどれも 1 行に収まり、横にはみ出さない", async ({ page }) => {
    test.skip(page.viewportSize()!.width >= 640, "スマートフォンの幅だけで見る");
    await page.goto(`${DUMMY}/approvals`);
    for (const name of ["Sessions", "Repositories"]) {
      const label = page.locator(".nd-band").getByRole("link", { name, exact: true }).locator("span");
      await expect(label).toBeVisible();
      const { lines, cut } = await label.evaluate((e) => {
        const range = document.createRange();
        range.selectNodeContents(e);
        return { lines: new Set([...range.getClientRects()].map(({ top }) => top)).size, cut: e.scrollWidth > e.clientWidth + 1 };
      });
      expect({ lines, cut }, name).toEqual({ lines: 1, cut: false });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
});
