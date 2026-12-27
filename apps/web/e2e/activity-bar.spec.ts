import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

// アクティビティバーとサイドバーの中身（docs/nd-factory/panel-layout.md の「アクティビティバーとサイドバー」、#2128・#2129・#2088）。
// 開閉と幅の並べ方は side-pane.spec.ts が、キー操作・名前・要対応の点は test/side-pane.test.tsx が見る

const DUMMY = "http://localhost:4174";
const A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const bar = (page: Page) => page.getByRole("toolbar", { name: "アクティビティバー" });
const icon = (page: Page, name: string) => bar(page).getByRole("button", { name, exact: true });
const side = (page: Page) => page.locator("#side");
const sessions = (page: Page) => page.locator(".nd-sessions");
// 会話を開いていないときの、リポジトリと検索の中身（ツリーと検索の結果は side-files.spec.ts が見る）
const files = (page: Page) => side(page).getByText(/^会話を開くと、そのセッションのリポジトリ(を|の中を)/);
// サイドバーのペイン。名前は、読み上げに残した今の中身の題
const region = (page: Page) => page.locator('.dv-groupview:has([data-layout-panel="side"])');

async function axe(page: Page, at: string): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), at).toEqual([]);
}

async function open(page: Page): Promise<void> {
  await page.goto(`${DUMMY}/`);
  await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
}

test.describe("サイドバーを横に並べる幅", () => {
  test.skip(({ viewport }) => viewport!.width !== 1280, "PC の幅だけで見る");

  test("アイコンで中身が替わり、今の中身のアイコンで畳み、もう一度で同じ幅で開く", async ({ page }) => {
    await open(page);
    const box = (await side(page).boundingBox())!;
    for (const name of ["リポジトリ", "検索"]) {
      await icon(page, name).click();
      await expect(files(page)).toBeVisible();
      await expect(sessions(page)).toBeHidden();
      await expect(icon(page, name)).toHaveAttribute("aria-pressed", "true");
      await expect(bar(page).locator('[aria-pressed="true"]')).toHaveCount(1);
      await expect(region(page)).toHaveAccessibleName(name);
      expect((await side(page).boundingBox())!.width).toBe(box.width);
    }
    await icon(page, "検索").click();
    await expect(side(page)).toBeHidden();
    await expect(bar(page).locator('[aria-pressed="true"]')).toHaveCount(0);
    await icon(page, "検索").click();
    await expect(files(page)).toBeVisible();
    expect((await side(page).boundingBox())!.width).toBe(box.width);
    await icon(page, "セッション").click();
    await expect(sessions(page)).toBeVisible();
    await expect(files(page)).toHaveCount(0);
  });

  test("どの中身でも、サイドバーにタブの列・「×」・「⋯」が無く、中身がペインの上端から始まり、題を読み上げの領域の名前に残す。明暗で axe の違反が無い", async ({ page }) => {
    // 5 つの中身を明暗で検査する
    test.setTimeout(90_000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page);
    const names = ["セッション", "承認待ち・問い合わせ", "リポジトリ", "検索", "文書"];
    const icons = page.locator(".nd-activity-bar button[aria-pressed]");
    await expect(icons).toHaveCount(names.length);
    for (const [i, name] of names.entries()) {
      if (i > 0) await icons.nth(i).click();
      await expect(icons.nth(i)).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByRole("region", { name, exact: true }).locator("#side")).toBeVisible();
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        for (const part of [".dv-tabs-and-actions-container", ".dv-tab", ".dv-default-tab-action", ".nd-layout-menu"]) await expect(region(page).locator(part).filter({ visible: true }), `${name} ${part}`).toHaveCount(0);
        const [header, pane, body] = [(await page.locator(".nd-header").boundingBox())!, (await region(page).boundingBox())!, (await side(page).boundingBox())!];
        expect([pane.y, body.y, body.height], name).toEqual([header.y + header.height, pane.y, pane.height]);
        await axe(page, `${name} ${colorScheme}`);
      }
    }
    // 会話のペインのタブの列は残る
    await expect(page.locator(".nd-panels .dv-tabs-and-actions-container").filter({ visible: true })).toHaveCount(1);
  });
});

test.describe("スマートフォンの幅の下端の帯", () => {
  test.skip(({ viewport }) => viewport!.width >= 640, "スマートフォンの幅だけで見る");

  const band = (page: Page, name: string) => page.locator(".nd-band").getByRole("link", { name, exact: true });
  const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

  // 日本語の名前は mobile-layout.spec.ts が見る
  test.describe("英語", () => {
    test.use({ locale: "en-US" });

    test("下端の帯の名前が、どれも 1 行に収まり、横にはみ出さない", async ({ page }) => {
      await page.goto(`${DUMMY}/approvals`);
      for (const name of ["Sessions", "Repositories"]) {
        const label = band(page, name).locator("span");
        await expect(label).toBeVisible();
        const { lines, cut } = await label.evaluate((e) => {
          const range = document.createRange();
          range.selectNodeContents(e);
          return { lines: new Set([...range.getClientRects()].map(({ top }) => top)).size, cut: e.scrollWidth > e.clientWidth + 1 };
        });
        expect({ lines, cut }, name).toEqual({ lines: 1, cut: false });
      }
      expect(await fits(page)).toBe(true);
    });
  });

  test("「リポジトリ」を 1 つで開き、読み直しても残り、「セッション」で一覧へ戻る", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${DUMMY}/approvals`);
    await band(page, "リポジトリ").click();
    const opened = async () => {
      await expect(page.getByRole("heading", { level: 1, name: "リポジトリ" })).toBeVisible();
      await expect(page.locator("main").getByText("会話を開くと、そのセッションのリポジトリを出します")).toBeVisible();
      await expect(sessions(page)).toBeHidden();
      await expect(page.locator(".nd-band [aria-current]")).toHaveCount(1);
      await expect(band(page, "リポジトリ")).toHaveAttribute("aria-current", "page");
    };
    await opened();
    expect(await fits(page)).toBe(true);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await axe(page, colorScheme);
    }
    await page.reload();
    await opened();
    await band(page, "セッション").click();
    await expect(sessions(page)).toBeVisible();
    await expect(page.getByRole("heading", { name: "リポジトリ" })).toHaveCount(0);
    await expect(band(page, "セッション")).toHaveAttribute("aria-current", "page");
    await expect(band(page, "リポジトリ")).not.toHaveAttribute("aria-current");
  });
});
