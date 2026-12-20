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

  test("境界線のドラッグで幅が変わり、読み込み直しても同じ幅で開く。資料の幅は変わらない", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openConversation(page);
    await expectPanel(page, 360);
    await dragBy(page, -80);
    await expectPanel(page, 440);
    await page.reload();
    await expectPanel(page, 440);
    await dragBy(page, 900);
    await expectPanel(page, 280);
    await dragBy(page, -100);
    await openConversation(page, "approval");
    await expectPanel(page, (1440 - 270) * 0.6);
    await divider(page).focus();
    await page.keyboard.press("Home");
    await expectPanel(page, 280);
    await openConversation(page);
    await expectPanel(page, 380);
    await divider(page).dblclick();
    await expectPanel(page, 360);
  });

  for (const width of [1024, 1440]) {
    test(`${width} px で左右のペインをどちらも最大にしても、会話の欄が 400 px 以上残り、横にはみ出さない`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await openConversation(page);
      for (const name of ["左ペインの幅", "補助パネルの幅"]) {
        await page.getByRole("separator", { name }).focus();
        await page.keyboard.press("End");
      }
      // 右の上限は左の幅で変わる。左を広げた後の上限を 1 回だけ読むと、描き直す前の上限と比べてしまうので、今と上限を同じ時に読む
      await expect.poll(() => divider(page).evaluate((el) => el.getAttribute("aria-valuenow") === el.getAttribute("aria-valuemax"))).toBe(true);
      const fits = async () => {
        expect(await widthOf(page, ".nd-local-main")).toBeGreaterThanOrEqual(400);
        expect(await widthOf(page, ".nd-panel")).toBeGreaterThanOrEqual(280);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      };
      await fits();
      await testInfo.attach(`both-max-${width}`, { body: await page.screenshot(), contentType: "image/png" });
      // 右を最大にしたまま左を広げても、資料に替えても守る
      await page.getByRole("separator", { name: "左ペインの幅" }).focus();
      await page.keyboard.press("Home");
      await fits();
      await divider(page).focus();
      await page.keyboard.press("End");
      await page.getByRole("separator", { name: "左ペインの幅" }).focus();
      await page.keyboard.press("End");
      await fits();
    });
  }

  test("窓を狭めると描く幅だけを縮め、読み上げの値も合わせる。広げると、覚えた幅に戻る", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openConversation(page);
    await dragBy(page, -200);
    await expectPanel(page, 560);
    await page.setViewportSize({ width: 1100, height: 900 });
    await expectPanel(page, 1100 - 270 - 464);
    await expect(divider(page)).toHaveAttribute("aria-valuenow", "366");
    await expect(divider(page)).toHaveAttribute("aria-valuemax", "366");
    await page.setViewportSize({ width: 1440, height: 900 });
    await expectPanel(page, 560);
  });

  test("見出しのボタンで開閉でき、開閉でも、長い会話を送っても、ボタンの位置が動かない。閉じた後は、読み込み直しても閉じたまま", async ({ page }, testInfo) => {
    for (const width of [1024, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await openConversation(page);
      const at = await panelToggle(page).boundingBox();
      await expect(panel(page).getByRole("button", { name: "閉じる" })).toBeHidden();
      await testInfo.attach(`open-${width}`, { body: await page.screenshot(), contentType: "image/png" });
      expect(await smallTargets(page)).toEqual([]);
      await panelToggle(page).click();
      await expect(panel(page)).toHaveCount(0);
      await expect(divider(page)).toHaveCount(0);
      expect(await panelToggle(page).boundingBox()).toEqual(at);
      await testInfo.attach(`closed-${width}`, { body: await page.screenshot(), contentType: "image/png" });
      // 見出しと同じ行にあり、見出しのほかの操作に重ならない
      const head = (await page.locator(".nd-local-head").boundingBox())!;
      expect(at!.x).toBeGreaterThanOrEqual(head.x + head.width);
      await page.evaluate(() => window.scrollTo(0, 0));
      const actions = (await page.locator(".nd-local-actions .nd-menu-button").first().boundingBox())!;
      expect(Math.abs(actions.y - at!.y)).toBeLessThan(2);
      await page.reload();
      await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
      await expect(panel(page)).toHaveCount(0);
      await panelToggle(page).press("Enter");
      await expect(panel(page)).toBeVisible();
      await expect(panelToggle(page)).toBeFocused();
      expect(await panelToggle(page).boundingBox()).toEqual(at);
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
