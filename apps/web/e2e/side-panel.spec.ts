import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { smallTargets } from "./support/measure.ts";
import { panelToggle } from "./support/panel.ts";

// 補助パネルの開閉と幅（docs/nd-factory/detail/web-screens.md の「補助パネル」、#955）

const DUMMY = "http://localhost:4174";
const divider = (page: Page) => page.getByRole("separator", { name: "補助パネルの幅" });
const panel = (page: Page) => page.locator(".nd-panel");
const widthOf = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())?.width ?? 0;
const expectPanel = (page: Page, width: number) => expect.poll(() => widthOf(page, ".nd-panel")).toBe(width);

async function openConversation(page: Page, kind: string | null = "queue"): Promise<void> {
  await page.goto(`${DUMMY}/`);
  const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
  await page.goto(`${DUMMY}${href}${kind === null ? "" : `?panel=${kind}`}`);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
}

// パネルの左端を、x だけ動かして離す
async function dragBy(page: Page, x: number): Promise<void> {
  const box = (await panel(page).boundingBox())!;
  await page.mouse.move(box.x, 400);
  await page.mouse.down();
  await page.mouse.move(box.x + x, 400, { steps: 4 });
  await page.mouse.up();
}

test.describe("会話の横に並べる幅", () => {
  test.skip(({ viewport }) => viewport!.width !== 1280, "PC の幅だけで見る");

  // パネルの配置（1024 px 以上。panel-layout.md）では、補助パネルは配置の 1 つのパネルで、幅は配置の境目で変え、配置とともに覚える。
  // 進捗と資料で幅を分けて覚える形は、補助パネルを進捗と問い合わせのパネルに分けるとき（子の Issue 4）に、パネルごとの大きさになる
  const sideSash = (page: Page) => page.getByRole("separator", { name: "パネルの境目" }).last();

  test("配置の境目のドラッグとキーで幅が変わり、読み込み直しても、資料に替えても同じ幅で開く", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openConversation(page);
    await expectPanel(page, 360);
    await expect(divider(page)).toHaveCount(0);
    await dragBy(page, -80);
    await expectPanel(page, 440);
    await page.reload();
    await expectPanel(page, 440);
    await openConversation(page, "approval");
    await expectPanel(page, 440);
    await sideSash(page).focus();
    await page.keyboard.press("End");
    await expectPanel(page, 280);
    await page.keyboard.press("ArrowLeft");
    await expectPanel(page, 296);
  });

  for (const width of [1024, 1440]) {
    test(`${width} px で左右のパネルをどちらも最大にしても、会話の欄が 400 px 以上残り、横にはみ出さない`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await openConversation(page);
      const fits = async () => {
        expect(await widthOf(page, ".nd-local-main")).toBeGreaterThanOrEqual(400);
        expect(await widthOf(page, ".nd-panel")).toBeGreaterThanOrEqual(280);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      };
      const sashes = page.getByRole("separator", { name: "パネルの境目" });
      await sashes.first().focus();
      await page.keyboard.press("End");
      await sashes.last().focus();
      await page.keyboard.press("Home");
      await fits();
      await testInfo.attach(`both-max-${width}`, { body: await page.screenshot(), contentType: "image/png" });
      // 右を最大にしたまま左を広げても、資料に替えても守る
      await sashes.first().focus();
      await page.keyboard.press("End");
      await fits();
      await openConversation(page, "approval");
      await fits();
    });
  }

  test("窓を狭めると、左ペインの幅を保ち、右の補助パネルから下限まで縮め、残りを会話から縮める。読み上げの値も合わせる", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openConversation(page);
    await dragBy(page, -200);
    await expectPanel(page, 560);
    await page.setViewportSize({ width: 1100, height: 900 });
    await expectPanel(page, 280);
    await expect(sideSash(page)).toHaveAttribute("aria-valuenow", String(1100 - 270 - 280));
    expect(await widthOf(page, ".nd-side")).toBe(270);
    expect(await widthOf(page, ".nd-local-main")).toBeGreaterThanOrEqual(400);
  });

  test("見出しのボタンで開閉でき、開閉でも、長い会話を送っても、会話のパネルの右上から動かない。閉じた後は、読み込み直しても閉じたまま", async ({ page }, testInfo) => {
    // パネルの配置では、開閉のボタンは会話のパネルの見出しの右端にあり、補助パネルを開閉すると会話のパネルの幅とともに動く。会話のパネルの右端と上端からの距離で見る
    const placeOf = async () => {
      const [toggle, body] = [(await panelToggle(page).boundingBox())!, (await page.locator(".nd-panels .nd-body").boundingBox())!];
      return { right: Math.round(body.x + body.width - toggle.x), top: Math.round(toggle.y - body.y), width: toggle.width, height: toggle.height };
    };
    for (const width of [1024, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await openConversation(page);
      const at = await panelToggle(page).boundingBox();
      const place = await placeOf();
      await expect(panel(page).getByRole("button", { name: "閉じる" })).toBeHidden();
      await testInfo.attach(`open-${width}`, { body: await page.screenshot(), contentType: "image/png" });
      expect(await smallTargets(page)).toEqual([]);
      await panelToggle(page).click();
      await expect(panel(page)).toHaveCount(0);
      await expect(divider(page)).toHaveCount(0);
      await expect.poll(placeOf).toEqual(place);
      await testInfo.attach(`closed-${width}`, { body: await page.screenshot(), contentType: "image/png" });
      // 見出しと同じ行の右端にあり、見出しのほかの操作に重ならない
      const menu = (await page.locator(".nd-local-actions .nd-menu-button").first().boundingBox())!;
      expect((await panelToggle(page).boundingBox())!.x).toBeGreaterThanOrEqual(menu.x + menu.width);
      await page.evaluate(() => (document.querySelector(".nd-panels .nd-body") ?? window).scrollTo(0, 0));
      const actions = (await page.locator(".nd-local-actions .nd-menu-button").first().boundingBox())!;
      expect(Math.abs(actions.y - at!.y)).toBeLessThan(2);
      await page.reload();
      await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
      await expect(panel(page)).toHaveCount(0);
      await panelToggle(page).press("Enter");
      await expect(panel(page)).toBeVisible();
      await expect(panelToggle(page)).toBeFocused();
      await expect.poll(placeOf).toEqual(place);
    }
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
      expect(violations.map((v) => v.id)).toEqual([]);
    }
  });
});

test("1024 px 未満では境界線を出さず、パネルの「閉じる」で閉じる。見出しのボタンの位置は動かない", async ({ page }) => {
  if (page.viewportSize()!.width >= 1024) await page.setViewportSize({ width: 1023, height: 800 });
  await openConversation(page, null);
  // 見出しは会話と一緒に送られることがあるので、見出しの 1 行目の中の位置で見る。スマートフォンの幅では、留める 1 行目だけが箱を持つ（#1213）
  const place = async () => {
    const [head, toggle] = [(await page.locator(".nd-local-head .nd-chat-head").boundingBox())!, (await panelToggle(page).boundingBox())!];
    return [head.x + head.width - toggle.x - toggle.width, toggle.y - head.y].map(Math.round);
  };
  const at = await place();
  expect(at[0]).toBe(0);
  await panelToggle(page).click();
  await expect(panel(page)).toBeFocused();
  await expect(divider(page)).toBeHidden();
  await panel(page).getByRole("button", { name: "閉じる" }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(panelToggle(page)).toBeFocused();
  expect(await place()).toEqual(at);
});
