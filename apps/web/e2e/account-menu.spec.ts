import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { fakeSignout, signIn, stubNetwork } from "./support/network.ts";
import { paneled } from "./support/panel.ts";

// 人のマークから開くアカウントのメニュー（docs/nd-factory/detail/web-navigation.md の「ナビゲーション」、#2221）。
// 幅はテストの中で決めるので、枠は 1 つだけで打つ

const DUMMY = "http://localhost:4174";
const TEAM = "/t/team_01935b4e-7c2a-7d10-8f3e-00000000a001";
// 見本のデータの、メニューの行と行き先。要対応が 1 件ある
const ROWS = [
  ["PC の動作環境に対応が必要です", /\/me\/machines\?item=environment&machine=/],
  [/^設定/, /\/me$/],
  ["シークレット", /\/me\?item=secrets$/],
  ["通知", /\/me\?item=notifications$/],
  ["所有PC", /\/me\/machines$/],
  ["ndf設定", /\/me\/ndf-settings$/],
  // 見本のプロジェクトは 2 件なので、一覧を開く
  ["プロジェクト", `${DUMMY}/projects`],
  ["チーム", `${DUMMY}${TEAM}`],
] as const;

test.skip(({ viewport }) => viewport!.width !== 1280, "幅はテストの中で変えるので、1 つの枠だけで見る");

const bar = (page: Page) => page.getByRole("toolbar", { name: "アクティビティバー" });
const mark = (page: Page) => page.locator('.nd-account > button[data-nav="account"]');
const panel = (page: Page) => page.locator(".nd-account > .nd-menu-panel");
const settingsLink = (page: Page) => panel(page).getByRole("link", { name: /^設定/ });

async function open(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 800 });
  await page.goto(`${DUMMY}/`);
  await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
}

// サインインした本番の配信物で、会話を 1 つ開く。見本のデータはサインアウトを出さない
async function openSignedIn(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 800 });
  const world = newWorld({ session: sessionRow() });
  pushLines(world, [humanLine(1)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await fakeSignout(page);
  await serveLocal(page, world);
  await signIn(page, urlOf());
}

for (const width of [800, 1280]) {
  test.describe(`${width} px`, () => {
    test("歯車でなく人のマークが一番下に出て、同じ行のメニューが横から上へ、端で切れずに開く", async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await open(page, width);
      await expect(bar(page).getByRole("button", { name: "設定", exact: true })).toHaveCount(0);
      await expect(bar(page).getByRole("button").last()).toHaveAccessibleName("アカウントと設定 要対応 1 件");
      await expect(mark(page)).toHaveAttribute("title", "アカウントと設定 要対応 1 件");
      await expect(mark(page).locator("[data-count]")).toHaveText("1");
      // 一覧の下のアカウント欄は無く、入口は 1 つだけ
      await expect(page.locator(".nd-account")).toHaveCount(1);
      await expect(page.locator("#side .nd-account")).toHaveCount(0);

      await mark(page).click();
      await expect(panel(page).getByRole("link")).toHaveText(ROWS.map(([name]) => name));
      await expect(panel(page).locator(":scope > :first-child")).toContainText("2 チームに所属");
      const [button, box] = [(await mark(page).boundingBox())!, (await panel(page).boundingBox())!];
      expect(box.x).toBeGreaterThanOrEqual(button.x + button.width);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(button.y + button.height);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      // サイドバー・本文・パネルの境目の線の下に隠れず、面の全体が手前に出る
      const covered = await panel(page).evaluate((e) => {
        const r = e.getBoundingClientRect();
        const hidden: string[] = [];
        for (let y = r.top + 8; y < r.bottom - 8; y += 16) for (let x = r.left + 8; x < r.right - 8; x += 1) if (!e.contains(document.elementFromPoint(x, y))) hidden.push(`${x},${y}`);
        return hidden;
      });
      expect(covered).toEqual([]);
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
        expect(violations.map((v) => v.id), colorScheme).toEqual([]);
      }
    });

    test("メニューのどの行も、今までと同じ所へ移る", async ({ page }) => {
      for (const [index, [, url]] of ROWS.entries()) {
        await open(page, width);
        await mark(page).click();
        await expect(panel(page).getByRole("link")).toHaveCount(ROWS.length);
        await panel(page).getByRole("link").nth(index).click();
        await expect(page).toHaveURL(url);
        await expect(panel(page)).toBeHidden();
      }
    });

    test("配色テーマを選べ、サインアウトできる", async ({ page }) => {
      await openSignedIn(page, width);
      await mark(page).click();
      const ground = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      const before = await ground();
      await panel(page).getByRole("combobox", { name: "配色テーマ", exact: true }).selectOption("monokai");
      await expect.poll(ground).not.toBe(before);
      await panel(page).getByRole("button", { name: "サインアウト" }).click();
      await expect(page).toHaveURL(/\/signed-out$/);
    });

    test("サイドバーを畳んでいても、承認待ちの一覧を出していても開く", async ({ page }) => {
      await open(page, width);
      await bar(page).getByRole("button", { name: "承認待ち・問い合わせ" }).click();
      await expect(page.locator('#side[data-kind="approvals"]')).toBeVisible();
      await mark(page).click();
      await expect(settingsLink(page)).toBeVisible();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Control+b");
      await expect(page.locator("#side")).toBeHidden();
      await mark(page).click();
      await settingsLink(page).click();
      await expect(page).toHaveURL(/\/me$/);
    });

    test("キーボードだけで開いて行を選び、Esc で閉じて人のマークへ戻る。矢印の移動はそのまま動く", async ({ page }) => {
      await open(page, width);
      await bar(page).getByRole("button", { name: "セッション", exact: true }).focus();
      await page.keyboard.press("End");
      await expect(mark(page)).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(settingsLink(page)).toBeVisible();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await expect(settingsLink(page)).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(panel(page)).toBeHidden();
      await expect(mark(page)).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expect(bar(page).getByRole("button", { name: "新しいセッション" })).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(mark(page)).toBeFocused();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\/me$/);
    });

    test("外側を押すと閉じ、フォーカスは人のマークへ戻る。操作できる所を押したときは、そこへ移る", async ({ page }) => {
      await open(page, width);
      await mark(page).click();
      await expect(settingsLink(page)).toBeVisible();
      await page.mouse.click(width - 20, 400);
      await expect(panel(page)).toBeHidden();
      await expect(mark(page)).toBeFocused();
      await mark(page).click();
      await page.locator(".nd-teams > button").click();
      await expect(panel(page)).toBeHidden();
      await expect(page.locator(".nd-teams > button")).toBeFocused();
      await expect(page.locator(".nd-teams > .nd-menu-panel")).toBeVisible();
    });
  });
}

test("設定のパネルを開いているとき、「設定」で、開いていた項目のままそのタブへ移る", async ({ page }) => {
  expect(paneled(page.viewportSize()!)).toBe(true);
  await open(page, 1280);
  const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
  await page.goto(`${DUMMY}${href}`);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
  await mark(page).click();
  await panel(page).getByRole("link", { name: "シークレット", exact: true }).click();
  await expect(page).toHaveURL(/\/me\?item=secrets$/);
  await page.locator('[data-layout-tab="chat"]').click();
  await expect(page).toHaveURL(new RegExp(`${href}$`));
  await mark(page).click();
  await settingsLink(page).click();
  await expect(page).toHaveURL(/\/me\?item=secrets$/);
  await expect(page.locator('[data-panel-host="settings"] [data-item="secrets"] .nd-settings-body')).toBeVisible();
  await expect(page.locator('[data-layout-tab="settings"]')).toHaveCount(1);
});

test("390 px では、ヘッダーの人のマークから同じメニューが開き、サインアウトもできる", async ({ page }) => {
  await open(page, 390);
  await expect(bar(page)).toHaveCount(0);
  await expect(page.locator(".nd-account")).toHaveCount(1);
  await expect(page.locator(".nd-header").getByRole("button", { name: "アカウントと設定 要対応 1 件" })).toBeVisible();
  await mark(page).click();
  await expect(panel(page).getByRole("link")).toHaveText(ROWS.map(([name]) => name));
  const [header, box] = [(await page.locator(".nd-header").boundingBox())!, (await panel(page).boundingBox())!];
  expect(box.y).toBeGreaterThanOrEqual(header.y + header.height);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await page.keyboard.press("Escape");
  await expect(mark(page)).toBeFocused();
  await mark(page).click();
  await settingsLink(page).click();
  await expect(page).toHaveURL(/\/me$/);
  await openSignedIn(page, 390);
  await mark(page).click();
  await panel(page).getByRole("button", { name: "サインアウト" }).click();
  await expect(page).toHaveURL(/\/signed-out$/);
});
