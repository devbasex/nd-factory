import { expect, type Locator, type Page, test } from "@playwright/test";
import { hiddenFocus, overflowingLabels } from "./support/measure.ts";

// 枠の動き（docs/nd-factory/detail/web-navigation.md の「ナビゲーション」と web-ui.md の「端末の幅」）。
// ブラウザーが計算するものだけを見る: キーボードでのフォーカスの移り・固定の帯・幅に収まるか。
// 枠とメニューの中身と行き先は、単体テストの apps/web/test/frame-app.test.tsx と home.test.tsx が見る

const DUMMY = "http://localhost:4174";
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM_PATH = `/t/${TEAM_A}`;

const teams = (page: Page) => page.locator(".nd-teams");
const account = (page: Page) => page.locator(".nd-account");
const rows = (page: Page) => page.locator(".nd-sessions [data-local-session]:visible");
const widthOf = (page: Page) => page.viewportSize()!.width;
const isTablet = (page: Page) => widthOf(page) === 768;
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

// target にフォーカスが移るまで Tab を送る
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((e) => e === document.activeElement)) return;
  }
  throw new Error("Tab で移れない");
}

test("キーボードだけで、チームの切り替え・セッションの一覧・設定へ移れ、どの面でも横にはみ出さない", async ({ page }) => {
  test.skip(isTablet(page), "枠の形は 640 px の前と後の 2 つなので、スマートフォンと PC で見る");
  await page.goto(`${DUMMY}/`);
  // 会話 2 つと、会話のまだ無いセッション 3 つ（動いているもの・準備の途中・始めるのに失敗したもの）。止まった 1 つは畳んである。
  // 失敗したものは停止中と分けて畳まない（#1602）
  await expect(rows(page)).toHaveCount(5);
  expect(await fits(page)).toBe(true);

  // チームの切り替え。Escape で閉じると、ボタンへ戻る
  const button = teams(page).locator("> button");
  await tabTo(page, button);
  await page.keyboard.press("Enter");
  await expect(button).toHaveAttribute("aria-expanded", "true");
  expect(await fits(page)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await expect(button).toBeFocused();
  await page.keyboard.press("Enter");
  await tabTo(page, teams(page).locator(`[data-team="${TEAM_A}"]`));
  await page.keyboard.press("Enter");
  await expect(button).toHaveText("acme");
  await expect(button).toBeFocused();
  // 会話はチームが分からず、セッションのコンテナはプロジェクトのリポジトリから分かる
  await expect(rows(page)).toHaveCount(3);
  await tabTo(page, page.getByRole("button", { name: "すべてのチームを表示" }));
  expect(await overflowingLabels(page)).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(rows(page)).toHaveCount(5);

  // 一覧の行から会話を開く
  await page.locator(".nd-skip").focus();
  await tabTo(page, rows(page).first().getByRole("link"));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/sessions\/organizer-1$/);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
  expect(await fits(page)).toBe(true);

  // アカウントのメニューから設定を開く。スマートフォンの幅では、会話のページのままヘッダーの人のマークから開く（#995）
  await page.locator(".nd-skip").focus();
  if (widthOf(page) >= 640) {
    // アクティビティバーはタブキーで 1 つにだけ止まり、列の中は矢印と End で移る
    await tabTo(page, page.locator('.nd-activity-bar [tabindex="0"]'));
    await page.keyboard.press("End");
    await expect(account(page).locator("> button")).toBeFocused();
  } else await tabTo(page, account(page).locator("> button"));
  await page.keyboard.press("Enter");
  await tabTo(page, account(page).getByRole("link", { name: /^設定/ }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${DUMMY}/me`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("設定");
  expect(await fits(page)).toBe(true);
});

test("スマートフォンの幅では、ヘッダーが 1 行に収まり、どのマークも 44 px 以上で押せ、長いチームの名前でも横にはみ出さない", async ({ page }) => {
  test.skip(widthOf(page) >= 640, "スマートフォンの幅だけで見る");
  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 780 });
    await page.goto(`${DUMMY}/`);
    await expect(teams(page)).toBeVisible();
    const text = teams(page).locator(".nd-menu-text");
    await text.evaluate((e) => (e.textContent = "長".repeat(80)));
    const tops = await page.locator(".nd-header > :not(.nd-band):visible").evaluateAll((all) => all.map((e) => Math.round(e.getBoundingClientRect().y + e.getBoundingClientRect().height / 2)));
    expect(Math.max(...tops) - Math.min(...tops), `幅 ${width}px ${tops.join("・")}`).toBeLessThanOrEqual(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `幅 ${width}px`).toBe(width);
    const sizes = await page.locator(".nd-header :is(a, button):visible").evaluateAll((all) => all.map((e) => [e.getAttribute("data-nav") ?? e.className, e.getBoundingClientRect().width, e.getBoundingClientRect().height] as const));
    if (width >= 360) for (const [name, w, h] of sizes) expect(Math.min(w, h), `幅 ${width}px ${name}`).toBeGreaterThanOrEqual(44);
  }
});

test("件数にまとめた監査の記録の件数は、PC とスマートフォンの幅に収まる（#3342）", async ({ page }) => {
  test.skip(widthOf(page) !== 1280, "幅はテストの中で変える");
  await page.goto(`${DUMMY}${TEAM_PATH}?item=audit`);
  const count = page.locator('[data-item="audit"] [data-part="record-count"]');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(count).toHaveText("同じ操作 1,234 件");
    const box = (await count.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(await fits(page)).toBe(true);
  }
});

const FOCUS_PATHS = [
  "/",
  "/approvals",
  "/me",
  `/p/${PROJECT_A}`,
  "/me/machines",
  `/p/${PROJECT_A}/approvals/apr_01935b4e-7c2a-7d10-8f3e-00000000d002`,
  TEAM_PATH,
  "/m/mch_01935b4e-7c2a-7d10-8f3e-00000000e201/c/dev-1-a1b2c3/sessions/organizer-1",
];

for (const path of FOCUS_PATHS) {
  test(`${path} で順にフォーカスを送っても、固定の帯が要素を隠さない`, async ({ page }) => {
    test.skip(isTablet(page), "帯の形は 640 px の前と後の 2 つなので、スマートフォンと PC で見る");
    // 送る量が多くなるよう、低い画面で確かめる
    await page.setViewportSize({ width: widthOf(page), height: 600 });
    await page.goto(`${DUMMY}${path}`);
    await expect(page.locator("main h1")).toBeVisible();
    await expect(page.locator('main [data-state="loading"]')).toHaveCount(0);
    expect(await hiddenFocus(page)).toEqual([]);
  });
}

test("設計の承認の詳細で変更要求の直す所の欄を開いて順にフォーカスを送っても、答えの帯が欄とボタンを隠さない（#273。WCAG 2.4.11）", async ({ page }) => {
  test.skip(isTablet(page), "帯の形は 640 px の前と後の 2 つなので、スマートフォンと PC で見る");
  // 直す所の欄が帯の上に並ぶと、スマートフォンの幅で帯が下端に留まる。送る量が多くなるよう、低い画面で確かめる
  await page.setViewportSize({ width: widthOf(page), height: 600 });
  await page.goto(`${DUMMY}/p/${PROJECT_A}/approvals/apr_01935b4e-7c2a-7d10-8f3e-00000000d002`);
  await expect(page.locator("main h1")).toBeVisible();
  await page.locator(".nd-answer-bar").getByRole("button", { name: "変更要求", exact: true }).click();
  await expect(page.locator("main textarea")).toBeVisible();
  await page.evaluate(() => scrollTo(0, 0));
  expect(await hiddenFocus(page)).toEqual([]);
});

test("高さが 500px 未満のスマートフォンは、ヘッダーだけを固定して本文の高さを残す", async ({ page }) => {
  test.skip(widthOf(page) !== 1280, "幅はテストの中で変える");
  await page.setViewportSize({ width: 568, height: 320 });
  for (const path of [`/p/${PROJECT_A}`, "/"]) {
    await page.goto(`${DUMMY}${path}`);
    await expect(page.locator("main h1")).toBeVisible();
    const pinned = await page.evaluate(() =>
      [...document.querySelectorAll("body *")]
        .filter((e) => ["fixed", "sticky"].includes(getComputedStyle(e).position) && e.getBoundingClientRect().height > 0)
        .map((e) => e.className),
    );
    expect(pinned.filter((name) => name !== "nd-skip")).toEqual(["nd-header"]);
    const header = (await page.locator(".nd-header").boundingBox())!;
    expect(header.height).toBeLessThan(320 * 0.25);
  }
});
