import { expect, type Page, test } from "@playwright/test";

// 枠の細部（docs/nd-factory/detail/web-routes.md の「ナビゲーション」と web-foundation.md の「端末の幅」）。
// 今いる場所の題・持ち主のチームの行き先・主操作の固定の帯・横にしたスマートフォンの帯

const DUMMY = "http://localhost:4174";
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM_PATHS = [`/t/${TEAM_A}`, `/t/${TEAM_A}/execution`, `/t/${TEAM_A}/usage`, `/t/${TEAM_A}/audit`];

const place = (page: Page) => page.locator(".nd-place");
const widthOf = (page: Page) => page.viewportSize()!.width;

test("今いる場所（チーム › プロジェクト）を題に出し、押すと場所の一覧を開く", async ({ page }) => {
  await page.goto(`${DUMMY}/p/${PROJECT_A}`);
  const title = place(page).getByRole("button", { name: "場所を切り替える。今: acme › acme-web" });
  await expect(title).toHaveText("acme › acme-web");
  // スマートフォンは画面の上、タブレットと PC は左の帯の上端
  const box = (await title.boundingBox())!;
  const nav = (await page.locator(".nd-nav").boundingBox())!;
  expect(box.y).toBeLessThan(nav.y);
  if (widthOf(page) >= 640) expect(box.x + box.width).toBeLessThanOrEqual(nav.x + nav.width);
  await expect(place(page).getByRole("link")).toHaveCount(0);
  await title.click();
  await expect(place(page).getByRole("link", { name: "acme-lab", exact: true })).toBeVisible();

  await place(page).getByRole("link", { name: "acme", exact: true }).click();
  await expect(place(page).locator("button").first()).toHaveText("acme");
});

test("PC の幅の帯だけに、持ち主のチームの行き先を出す", async ({ page }) => {
  await page.goto(`${DUMMY}/p/${PROJECT_A}?role=owner`);
  const team = page.locator(".nd-nav-team");
  if (widthOf(page) < 1024) {
    await expect(place(page).locator("button").first()).toHaveText("acme › acme-web");
    await expect(team).toBeHidden();
    return;
  }
  await expect(team).toContainText("チーム acme（持ち主）");
  const links = team.getByRole("link");
  await expect(links).toHaveText(["チーム", "実行の場所", "使える量と費用", "操作の記録"]);
  expect(await links.evaluateAll((all) => all.map((a) => a.getAttribute("href")))).toEqual(TEAM_PATHS);
  await links.nth(2).click();
  await expect(page).toHaveURL(`${DUMMY}${TEAM_PATHS[2]}`);
  await expect(team.locator('[aria-current="page"]')).toHaveText("使える量と費用");

  await page.goto(`${DUMMY}/p/${PROJECT_A}?role=member`);
  await expect(place(page).locator("button").first()).toHaveText("acme › acme-web");
  await expect(team).toHaveCount(0);
});

test("スマートフォンの幅では、上の帯の主操作を下の帯のすぐ上の固定の帯に出す", async ({ page }) => {
  await page.goto(`${DUMMY}/p/${PROJECT_A}`);
  const action = page.locator(".nd-top-action");
  await expect(action.getByRole("link")).toBeVisible();
  const [bar, nav, title] = [(await action.boundingBox())!, (await page.locator(".nd-nav").boundingBox())!, (await page.locator("h1").boundingBox())!];
  if (widthOf(page) < 640) {
    expect(bar.y).toBeGreaterThan(title.y + title.height);
    expect(bar.width).toBe(widthOf(page));
    expect(Math.abs(bar.y + bar.height - nav.y)).toBeLessThanOrEqual(8);
    // 本文の終わりまで送ると、最後の要素が固定の帯の上に出る
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const last = (await page.locator("main > :last-child").last().boundingBox())!;
    expect(last.y + last.height).toBeLessThanOrEqual(bar.y);
  } else {
    expect(Math.abs(bar.y + bar.height / 2 - (title.y + title.height / 2))).toBeLessThan(bar.height);
  }
});

test("スマートフォンの幅では、下の帯の行き先の名前がどれも 1 行に収まり、横にはみ出さない", async ({ page }) => {
  test.skip(widthOf(page) >= 640, "下の帯はスマートフォンの幅だけにある");
  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 780 });
    await page.goto(`${DUMMY}/`);
    const names = page.locator(".nd-nav-item > span:nth-child(2)");
    await expect(names).toHaveText(["オーガナイザー", "承認待ち", "スプリント", "設定"]);
    const lines = await names.evaluateAll((all) =>
      all.map((name) => {
        const range = document.createRange();
        range.selectNodeContents(name);
        return range.getClientRects().length;
      }),
    );
    expect(lines, `幅 ${width}px`).toEqual([1, 1, 1, 1]);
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
      const bars = ".nd-nav, .nd-top-action, .nd-answer-bar, .nd-composer, .nd-chat-slots";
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
  `/p/${PROJECT_A}/settings`,
  `/p/${PROJECT_A}/approvals/apr_01935b4e-7c2a-7d10-8f3e-00000000d002`,
  TEAM_PATHS[0]!,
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

test("高さが 500px 未満のスマートフォンは、下の固定の帯を行き先の 1 つだけにして本文の高さを残す", async ({ page }) => {
  await page.setViewportSize({ width: 568, height: 320 });
  for (const path of [`/p/${PROJECT_A}`, "/"]) {
    await page.goto(`${DUMMY}${path}`);
    await expect(page.locator("main h1")).toBeVisible();
    const pinned = await page.evaluate(() =>
      [...document.querySelectorAll("body *")]
        .filter((e) => ["fixed", "sticky"].includes(getComputedStyle(e).position) && e.getBoundingClientRect().height > 0)
        .map((e) => e.className),
    );
    expect(pinned.filter((name) => name !== "nd-skip")).toEqual(["nd-nav"]);
    const nav = (await page.locator(".nd-nav").boundingBox())!;
    expect(nav.y).toBeGreaterThan(320 * 0.75);
  }
  // 640px 以上の幅では左の帯になり、下には何も固定しない
  await page.setViewportSize({ width: 844, height: 390 });
  const nav = (await page.locator(".nd-nav").boundingBox())!;
  expect([nav.x, nav.width]).toEqual([0, 96]);
});
