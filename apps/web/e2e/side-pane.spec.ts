import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { overflowingLabels, smallTargets } from "./support/measure.ts";

// 左ペインの開閉と幅（docs/nd-factory/detail/web-routes.md の「左ペインの開閉と幅」）

const DUMMY = "http://localhost:4174";
const KEY = "nd-side-pane";
const A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const side = (page: Page) => page.locator(".nd-side");
const divider = (page: Page) => page.getByRole("separator", { name: "左ペインの幅" });
const closeButton = (page: Page) => page.getByRole("button", { name: "左ペインを閉じる" });
const openButton = (page: Page) => page.getByRole("button", { name: "左ペインを開く" });
const boxOf = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())!;
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

// 左ペインが幅 width で出て、本文がその右端から画面の右端まで続く
async function expectSide(page: Page, width: number): Promise<void> {
  await expect.poll(async () => (await side(page).boundingBox())?.width ?? 0).toBe(width);
  const body = await boxOf(page, ".nd-body");
  expect([body.x, body.width]).toEqual([width, page.viewportSize()!.width - width]);
}

async function openConversation(page: Page, search = ""): Promise<void> {
  await page.goto(`${DUMMY}/`);
  const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
  await page.goto(`${DUMMY}${href}${search}`);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
}

// 分割線を x まで動かして離す
async function dragTo(page: Page, x: number): Promise<void> {
  const box = (await side(page).boundingBox())!;
  await page.mouse.move(box.x + box.width, 400);
  await page.mouse.down();
  await page.mouse.move(x, 400, { steps: 4 });
  await page.mouse.up();
}

test.describe("PC の幅", () => {
  test.skip(({ viewport }) => viewport!.width !== 1280, "PC の幅だけで見る");

  test("ボタン・Ctrl B・検索・コマンドで閉じて本文を全幅に広げ、元の幅で開く", async ({ page }, testInfo) => {
    await openConversation(page);
    await expectSide(page, 270);
    const shot = async (name: string) => {
      const path = testInfo.outputPath(`${name}.png`);
      await page.screenshot({ path });
      await testInfo.attach(name, { path, contentType: "image/png" });
    };
    await shot("side-pane-open-1280");

    await closeButton(page).click();
    await expect(side(page)).toBeHidden();
    await expectSide(page, 0);
    expect((await boxOf(page, ".nd-bar")).width).toBe(1280);
    expect([await fits(page), await smallTargets(page), await overflowingLabels(page)]).toEqual([true, [], []]);
    await shot("side-pane-closed-1280");
    // 閉じていても、新しいセッションを始められる
    await page.getByRole("banner").getByRole("button", { name: "新しいセッション" }).click();
    await expect(page.getByRole("dialog", { name: "新しいセッション" })).toBeVisible();
    await page.keyboard.press("Escape");
    await openButton(page).click();
    await expectSide(page, 270);

    await page.keyboard.press("Control+b");
    await expectSide(page, 0);
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox").fill("左ペイン");
    await page.getByRole("option", { name: "左ペインを開く" }).click();
    await expectSide(page, 270);
  });

  test("ドラッグと矢印キーで幅が変わって下限と上限で止まり、ダブルクリックで既定に戻る", async ({ page }) => {
    await openConversation(page);
    await dragTo(page, 350);
    await expectSide(page, 350);
    await dragTo(page, 900);
    await expectSide(page, 480);
    await dragTo(page, 20);
    await expectSide(page, 200);
    await divider(page).dblclick();
    await expectSide(page, 270);

    await divider(page).focus();
    await page.keyboard.press("ArrowRight");
    await expectSide(page, 286);
    await expect(divider(page)).toHaveAttribute("aria-valuenow", "286");
    await page.keyboard.press("ArrowLeft");
    await expectSide(page, 270);
    for (let i = 0; i < 6; i += 1) await page.keyboard.press("ArrowLeft");
    await expectSide(page, 200);
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowRight");
    await expectSide(page, 480);
    await expect(divider(page)).toHaveAttribute("aria-valuenow", "480");
  });

  test("再読み込みと、別の画面へ移った後も、開閉と幅を保つ", async ({ page }) => {
    await openConversation(page);
    await dragTo(page, 360);
    await page.reload();
    await expectSide(page, 360);
    await closeButton(page).click();
    await page.reload();
    await expect(openButton(page)).toBeVisible();
    await expectSide(page, 0);
    await page.goto(`${DUMMY}/me`);
    await expectSide(page, 0);
    await openButton(page).click();
    await expectSide(page, 360);
  });

  test("開いた状態と閉じた状態のどちらも、明暗で WCAG 2.2 AA の当たりが無い", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openConversation(page);
    for (const open of [true, false]) {
      if (!open) await closeButton(page).click();
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        const { violations } = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
        expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), `${open} ${colorScheme}`).toEqual([]);
      }
    }
  });
});

for (const [name, saved] of [
  ["閉じた状態", { open: false, width: 270 }],
  ["最大の幅", { open: true, width: 480 }],
] as const) {
  for (const panel of ["queue", "approval"]) {
    test(`左ペインが${name}でも、補助パネル（${panel}）と下端の帯が、左ペインにも会話にも重ならない`, async ({ page }) => {
      test.skip(page.viewportSize()!.width < 640, "左ペインを横に並べる幅だけで見る");
      await page.addInitScript(([key, value]) => localStorage.setItem(key!, value!), [KEY, JSON.stringify(saved)]);
      await openConversation(page);
      const url = new URL(page.url());
      url.searchParams.set("panel", panel);
      await page.goto(url.href);
      await expect(page.locator(".nd-panel")).toBeVisible();
      for (const width of page.viewportSize()!.width === 1280 ? [1024, 1280] : [640, 768]) {
        await page.setViewportSize({ width, height: 800 });
        const [box, bar] = [await boxOf(page, ".nd-panel"), await boxOf(page, ".nd-bar")];
        const left = saved.open ? (await side(page).boundingBox())!.width : 0;
        if (!saved.open) await expect(side(page)).toBeHidden();
        else expect(left).toBeCloseTo(Math.min(480, Math.max(270, width * 0.4)), 1);
        expect(box.x).toBeGreaterThanOrEqual(left);
        expect(Math.round(box.x + box.width)).toBe(width);
        expect(box.y + box.height).toBeLessThanOrEqual(bar.y + 0.5);
        expect([bar.x, bar.width, bar.y + bar.height]).toEqual([0, width, 800]);
        // 1024 px 未満のパネルは、会話を隠して本文の場所の全体に出す
        if (width < 1024) {
          expect(Math.abs(box.x - left)).toBeLessThan(0.5);
          await expect(page.locator(".nd-local-main")).toBeHidden();
        } else {
          const main = await boxOf(page, ".nd-local-main");
          expect(main.x).toBeGreaterThanOrEqual(left);
          expect(main.width).toBeGreaterThan(0);
          expect(main.x + main.width).toBeLessThanOrEqual(box.x + 0.5);
        }
        expect(await fits(page)).toBe(true);
      }
    });
  }
}

test("スマートフォンの幅では、閉じて広げた値を覚えていても、開閉の操作を出さず、一覧を全幅で出す", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "スマートフォンの幅だけで見る");
  const layout = async () => {
    await page.goto(`${DUMMY}/approvals`);
    await expect(page.locator("main h1")).toBeVisible();
    await page.locator('[data-nav="list"]').click();
    await expect(side(page)).toBeVisible();
    await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
    // 本文の高さは読み込み中と読み終わりで違うので、読み終わってから測る
    await expect(page.locator("main")).toContainText("一覧からセッションを選んでください");
    return page.evaluate(() =>
      [...document.querySelectorAll(".nd-header, .nd-header > *, .nd-side, .nd-side > *, .nd-body")]
        .filter((e) => e.checkVisibility())
        .map((e) => [e.className, e.getBoundingClientRect().toJSON()]),
    );
  };
  const before = await layout();
  await page.evaluate(([key, value]) => localStorage.setItem(key!, value!), [KEY, JSON.stringify({ open: false, width: 480 })]);
  expect(await layout()).toEqual(before);
  for (const hidden of [".nd-side-control", ".nd-side-divider"]) await expect(page.locator(hidden).filter({ visible: true })).toHaveCount(0);
  expect((await side(page).boundingBox())!.width).toBe(360);
  await page.keyboard.press("Control+b");
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("左ペイン");
  await expect(page.getByRole("option")).toHaveCount(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(JSON.stringify({ open: false, width: 480 }));
});
