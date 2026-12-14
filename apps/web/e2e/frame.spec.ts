import { expect, type Locator, type Page, test } from "@playwright/test";

// 枠の動き（docs/nd-factory/detail/web-routes.md の「ナビゲーション」と web-foundation.md の「端末の幅」）。
// キーボードでの移動・下端の帯・設定の区分のタブ・主操作の固定の帯・横にしたスマートフォン

const DUMMY = "http://localhost:4174";
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM_PATH = `/t/${TEAM_A}`;

const teams = (page: Page) => page.locator(".nd-teams");
const account = (page: Page) => page.locator(".nd-account");
const rows = (page: Page) => page.locator(".nd-sessions [data-local-session]:visible");
const widthOf = (page: Page) => page.viewportSize()!.width;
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
  await page.goto(`${DUMMY}/`);
  await expect(rows(page)).toHaveCount(2);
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
  await expect(rows(page)).toHaveCount(0);
  await tabTo(page, page.getByRole("button", { name: "すべてのチームを出す" }));
  await page.keyboard.press("Enter");
  await expect(rows(page)).toHaveCount(2);

  // 一覧の行から会話を開く
  await page.locator(".nd-skip").focus();
  await tabTo(page, rows(page).first().getByRole("link"));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/sessions\/organizer-1$/);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
  expect(await fits(page)).toBe(true);

  // アカウント欄から設定を開く。スマートフォンの幅では、先に一覧へ戻る
  if (widthOf(page) < 640) {
    await page.locator(".nd-skip").focus();
    await tabTo(page, page.locator('[data-nav="list"]'));
    await page.keyboard.press("Enter");
    await expect(rows(page)).toHaveCount(2);
  }
  await page.locator(".nd-skip").focus();
  await tabTo(page, account(page).locator("> button"));
  await page.keyboard.press("Enter");
  await tabTo(page, account(page).getByRole("link", { name: "設定" }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${DUMMY}/me`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("設定");
  expect(await fits(page)).toBe(true);
});

test("開いている会話の行に、今の場所の印を付ける", async ({ page }) => {
  test.skip(widthOf(page) < 640, "スマートフォンの幅では、会話と一覧を 1 つずつ出す");
  await page.goto(`${DUMMY}/`);
  await rows(page).first().getByRole("link").click();
  await expect(page.locator('.nd-sessions a[aria-current="page"]')).toHaveCount(1);
  await expect(rows(page).first().getByRole("link")).toHaveAttribute("aria-current", "page");
});

test("下端の帯に、つながりとマシンの起動中の数を出し、つながらない間は、つながりだけを出す", async ({ page, context }) => {
  test.skip(widthOf(page) < 640, "帯はスマートフォンの幅には無い");
  await page.goto(`${DUMMY}/`);
  const bar = page.locator(".nd-bar");
  await expect(bar.locator('[data-fact="connection"]')).toContainText("接続中");
  await expect(bar.locator('[data-fact="machine"]').first()).toHaveText("acme-pc-1 起動中 2");
  await context.setOffline(true);
  await expect(bar.locator("[data-fact]")).toHaveText(["○ つながっていません"]);
});

test("設定の 3 つの区分をタブで行き来し、今の区分に印を付ける（#621）", async ({ page }) => {
  const tabs = page.locator(".nd-settings-tabs a");
  await page.goto(`${DUMMY}${TEAM_PATH}`);
  await expect(page.locator('main [data-state="loading"]')).toHaveCount(0);
  await expect(tabs).toHaveText([/^自分/, /^自分のマシン/, /^チーム/]);
  expect(await tabs.evaluateAll((all) => all.map((a) => a.getAttribute("href")))).toEqual(["/me", "/me/machines", TEAM_PATH]);
  await expect(page.locator('.nd-settings-tabs [aria-current="page"]')).toHaveAttribute("data-tab", "team");
  await tabs.nth(1).click();
  await expect(page).toHaveURL(`${DUMMY}/me/machines`);
  await expect(page.locator('.nd-settings-tabs [aria-current="page"]')).toHaveAttribute("data-tab", "machines");
  await tabs.nth(0).click();
  await expect(page).toHaveURL(`${DUMMY}/me`);
  await expect(page.locator('[data-item="teams"]')).toBeVisible();
  expect(await fits(page)).toBe(true);
});

test("やめた設定の URL は、設定の「チーム」の項目へ移して開く（#621）", async ({ page }) => {
  const opened = (item: string) => page.locator(`[data-item="${item}"] > button`);
  for (const [old, item] of [
    [`/t/${TEAM_A}/usage`, "usage"],
    [`/t/${TEAM_A}/audit`, "audit"],
    [`/t/${TEAM_A}/projects/new`, "projects"],
    [`/p/${PROJECT_A}/settings`, "projects"],
  ] as const) {
    await page.goto(`${DUMMY}${old}`);
    await expect(page).toHaveURL(new RegExp(`/t/${TEAM_A}\\?.*item=${item}`));
    await expect(opened(item)).toHaveAttribute("aria-expanded", "true");
  }
  await page.goto(`${DUMMY}/t/${TEAM_A}/execution`);
  await expect(page).toHaveURL(`${DUMMY}${TEAM_PATH}`);
});

test("スマートフォンの幅では、画面の主操作を、下端の固定の帯に出す", async ({ page }) => {
  await page.goto(`${DUMMY}/p/${PROJECT_A}`);
  const action = page.locator(".nd-top-action");
  await expect(action.getByRole("link")).toBeVisible();
  const [bar, title] = [(await action.boundingBox())!, (await page.locator("h1").boundingBox())!];
  if (widthOf(page) < 640) {
    expect(bar.y).toBeGreaterThan(title.y + title.height);
    expect(bar.width).toBe(widthOf(page));
    expect(Math.abs(bar.y + bar.height - page.viewportSize()!.height)).toBeLessThanOrEqual(8);
    // 本文の終わりまで送ると、最後の要素が固定の帯の上に出る
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const last = (await page.locator("main > :last-child").last().boundingBox())!;
    expect(last.y + last.height).toBeLessThanOrEqual(bar.y);
  } else {
    expect(Math.abs(bar.y + bar.height / 2 - (title.y + title.height / 2))).toBeLessThan(bar.height);
  }
});

test("スマートフォンの幅では、ヘッダーが 1 行に収まり、長いチームの名前でも横にはみ出さない", async ({ page }) => {
  test.skip(widthOf(page) >= 640, "スマートフォンの幅だけで見る");
  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 780 });
    await page.goto(`${DUMMY}/`);
    await expect(teams(page)).toBeVisible();
    const text = teams(page).locator(".nd-menu-text");
    await text.evaluate((e) => (e.textContent = "長".repeat(80)));
    const tops = await page.locator(".nd-header > *:visible").evaluateAll((all) => all.map((e) => Math.round(e.getBoundingClientRect().y + e.getBoundingClientRect().height / 2)));
    expect(Math.max(...tops) - Math.min(...tops), `幅 ${width}px ${tops.join("・")}`).toBeLessThanOrEqual(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `幅 ${width}px`).toBe(width);
  }
});

// Tab で順に送り、フォーカスした要素が固定の帯の下に隠れていれば返す（WCAG 2.4.11）。帯の中の要素は除く
async function hiddenFocus(page: Page): Promise<string[]> {
  const hidden: string[] = [];
  await page.locator("main").focus();
  for (let i = 0; i < 80; i += 1) {
    await page.keyboard.press("Tab");
    const found = await page.evaluate(() => {
      const el = document.activeElement;
      if (el === null || el.closest("main") === null) return "end";
      const bars = ".nd-header, .nd-bar, .nd-top-action, .nd-answer-bar, .nd-chat-dock, .nd-local-head";
      if (el.closest(bars) !== null) return null;
      const box = el.getBoundingClientRect();
      const covered = [...document.querySelectorAll(bars)].some((bar) => {
        const b = bar.getBoundingClientRect();
        const fixed = ["fixed", "sticky"].includes(getComputedStyle(bar).position);
        return fixed && b.height > 0 && box.bottom > b.top + 1 && box.top < b.bottom && box.right > b.left && box.left < b.right;
      });
      const name = `${el.tagName} ${(el.textContent ?? "").trim().slice(0, 30)}`;
      return covered || box.bottom > innerHeight + 1 ? name : null;
    });
    if (found === "end") break;
    if (found !== null) hidden.push(found);
  }
  return hidden;
}

const FOCUS_PATHS = [
  "/",
  "/approvals",
  "/me",
  `/p/${PROJECT_A}`,
  "/me/machines",
  `/p/${PROJECT_A}/approvals/apr_01935b4e-7c2a-7d10-8f3e-00000000d002`,
  TEAM_PATH,
  "/m/mch_01935b4e-7c2a-7d10-8f3e-00000000e201/c/host/sessions/organizer-1",
];

for (const path of FOCUS_PATHS) {
  test(`${path} で順にフォーカスを送っても、固定の帯が要素を隠さない`, async ({ page }) => {
    // 送る量が多くなるよう、低い画面で確かめる
    await page.setViewportSize({ width: widthOf(page), height: 600 });
    await page.goto(`${DUMMY}${path}`);
    await expect(page.locator("main h1")).toBeVisible();
    await expect(page.locator('main [data-state="loading"]')).toHaveCount(0);
    expect(await hiddenFocus(page)).toEqual([]);
  });
}

test("高さが 500px 未満のスマートフォンは、ヘッダーだけを固定して本文の高さを残す", async ({ page }) => {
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
