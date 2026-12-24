import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { paneled } from "./support/panel.ts";

// 設定のパネル（docs/nd-factory/panel-layout.md の「設定のパネル」、#1647）。640 px 以上では、設定（R14・R19・R9・R23・R26）を
// 会話のペインのタブで開き、会話のタブを残す。URL はフォーカスのあるパネルの中身を指し、今の設定の URL も直に開ける

const DUMMY = "http://localhost:4174";
const TEAM_PATH = "/t/team_01935b4e-7c2a-7d10-8f3e-00000000a001";

test.skip(({ viewport }) => viewport!.width !== 1280, "パネルの配置で描く PC の幅だけで見る");

// 見えている組ごとの、タブの種類の並び。左から、上から順
const groups = (page: Page) =>
  page.locator(".nd-panels .dv-groupview").evaluateAll((views) =>
    views
      .filter((view) => view.getBoundingClientRect().width > 0)
      .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x || a.getBoundingClientRect().y - b.getBoundingClientRect().y)
      .map((view) => [...view.querySelectorAll("[data-layout-tab]")].map((tab) => tab.getAttribute("data-layout-tab"))),
  );
const tab = (page: Page, kind: string) => page.locator(`.nd-panels .dv-tab:has([data-layout-tab="${kind}"])`);
const group = (page: Page, kind: string) => page.locator(`.nd-panels .dv-groupview:has([data-layout-tab="${kind}"])`);
const settings = (page: Page) => page.locator('.nd-panels [data-panel-host="settings"]');
const conversation = (page: Page) => page.locator('.nd-panels [data-panel-host="chat"] .nd-chat-flow > li').first();
const itemBody = (page: Page, item: string) => settings(page).locator(`[data-item="${item}"] .nd-settings-body`);
const pathOf = (page: Page) => {
  const url = new URL(page.url());
  return `${url.pathname}${url.search}`;
};

async function openConversation(page: Page): Promise<string> {
  await page.goto(`${DUMMY}/`);
  const href = (await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href"))!;
  await page.goto(`${DUMMY}${href}`);
  await expect(conversation(page)).toBeVisible();
  return href;
}

async function openFromAccount(page: Page, row: string): Promise<void> {
  const account = page.locator(".nd-account:visible");
  await account.getByRole("button").first().click();
  await account.locator(row).click();
}

test("アカウントのメニューの「設定」「シークレット」「通知」で、会話のタブを残したまま設定のパネルのその項目が開く", async ({ page }) => {
  const chatPath = await openConversation(page);
  expect(await groups(page)).toEqual([["session"], ["chat"]]);

  // 「設定」は、会話のペインのタブに設定のパネルを開く。会話のタブは閉じない
  await openFromAccount(page, 'a[href="/me"]');
  await expect.poll(() => pathOf(page)).toBe("/me");
  await expect.poll(() => groups(page)).toEqual([["session"], ["chat", "settings"]]);
  await expect(settings(page).locator('.nd-settings[data-settings="me"]')).toBeVisible();
  await expect(tab(page, "settings")).toHaveText("設定");

  // 会話と並べて見るよう、設定のタブを会話のペインの右の端へ落として、サブペインへ動かす
  const content = group(page, "chat").locator(".dv-content-container");
  const box = (await content.boundingBox())!;
  await tab(page, "settings").dragTo(content, { targetPosition: { x: box.width - 8, y: box.height / 2 } });
  await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["settings"]]);

  // 「シークレット」「通知」は、会話を見たまま、同じ設定のパネルのその項目を開く
  for (const item of ["secrets", "notifications"]) {
    await openFromAccount(page, `[data-account="${item}"]`);
    await expect.poll(() => pathOf(page)).toBe(`/me?item=${item}`);
    await expect(itemBody(page, item)).toBeVisible();
    await expect(conversation(page)).toBeVisible();
    expect(await groups(page)).toEqual([["session"], ["chat"], ["settings"]]);
  }

  // 会話のタブを選ぶと、URL は会話へ戻り、設定のパネルは開いたまま残る
  await tab(page, "chat").click();
  await expect.poll(() => pathOf(page)).toBe(chatPath);
  await expect(itemBody(page, "notifications")).toBeVisible();
  // 設定のタブを選ぶと、URL は設定の開いていた項目へ戻る
  await tab(page, "settings").click();
  await expect.poll(() => pathOf(page)).toBe("/me?item=notifications");
  // 設定のタブの「×」で閉じると、URL は会話へ戻る。確認は出さない
  await tab(page, "settings").locator(".dv-default-tab-action").click();
  await expect.poll(() => groups(page)).toEqual([["session"], ["chat"]]);
  await expect.poll(() => pathOf(page)).toBe(chatPath);
  await expect(conversation(page)).toBeVisible();
});

test("今の設定の URL（?item= など）を直に開くと、設定のパネルでその区分と項目が開く", async ({ page }) => {
  for (const [path, tabOf, item] of [
    ["/me?item=secrets", "me", "secrets"],
    ["/me/machines", "machines", null],
    ["/projects", "projects", null],
    [`${TEAM_PATH}?item=members`, "team", "members"],
    ["/me/ndf-settings", "ndf", null],
    ["/admin?item=owners", "saas", null],
  ] as const) {
    await page.goto(`${DUMMY}${path}`);
    await expect(settings(page).locator(`.nd-settings[data-settings="${tabOf}"]`)).toBeVisible();
    if (item !== null) await expect(itemBody(page, item)).toBeVisible();
    // 設定のパネルは会話のペインのタブに開き、URL は開いたまま変えない。開いた会話が無いので、会話のペインには案内のページを置く
    await expect.poll(() => groups(page)).toEqual([["session"], ["page", "settings"]]);
    expect(pathOf(page)).toBe(path);
  }
});

test("アカウントのメニューから開いた設定のパネルは、上に探す欄、左に区分、右に項目を並べ、探すとほかの区分の項目も出して、選ぶとその項目を開く", async ({ page }) => {
  await openConversation(page);
  await openFromAccount(page, 'a[href="/me"]');
  const find = settings(page).getByRole("searchbox", { name: "設定を探す" });
  const tabs = settings(page).getByRole("navigation", { name: "設定の区分" });
  const row = settings(page).locator('[data-item="notifications"]');
  await expect(row).toBeVisible();
  for (const name of ["アカウント", "所有PC", "プロジェクト", "チーム", "ndf設定"]) await expect(tabs.getByRole("link", { name })).toBeVisible();
  const [top, left, right] = [(await find.boundingBox())!, (await tabs.boundingBox())!, (await row.boundingBox())!];
  expect(top.y + top.height).toBeLessThanOrEqual(left.y);
  expect(left.x + left.width).toBeLessThanOrEqual(right.x);

  await find.fill("メンバー");
  await expect(row).toBeHidden();
  const found = settings(page).locator('[data-part="settings-found"]').getByRole("link", { name: /メンバーと招待/ });
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).include('[data-panel-host="settings"]').analyze();
  expect(violations).toEqual([]);
  await found.click();
  await expect.poll(() => pathOf(page)).toBe(`${TEAM_PATH}?item=members`);
  await expect(itemBody(page, "members")).toBeVisible();
  await expect(find).toHaveValue("");
});

test("つながらない間は、チームの項目を設定のパネルの中だけで開けないと出し、会話は使い続けられる", async ({ page, context }) => {
  const chatPath = await openConversation(page);
  await context.setOffline(true);
  await openFromAccount(page, '[data-account="team"]');
  await expect.poll(() => new URL(page.url()).pathname).toBe(TEAM_PATH);
  await expect(settings(page).locator('[data-state="offlineNotCached"]')).toHaveText(/オンラインになると表示できます/);
  await expect(settings(page).getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  await expect(settings(page).locator(".nd-settings")).toHaveCount(0);
  // 会話のタブは残り、選べば同じ会話を出す
  expect(await groups(page)).toEqual([["session"], ["chat", "settings"]]);
  await tab(page, "chat").click();
  await expect.poll(() => pathOf(page)).toBe(chatPath);
  await expect(conversation(page)).toBeVisible();
  await expect(page.locator('.nd-panels [data-panel-host="chat"] [data-state="offlineNotCached"]')).toHaveCount(0);
});

test("幅が 640 px と 1024 px を跨いでも、設定の入力の途中の値とフォーカスを保ち、会話のタブは前の会話のまま残る", async ({ page }) => {
  const chatPath = await openConversation(page);
  await openFromAccount(page, 'a[href="/me"]');
  await expect(settings(page).locator('.nd-settings[data-settings="me"]')).toBeVisible();
  const name = page.locator('main [data-item="profile"]');
  await name.locator(".nd-settings-head").click();
  const box = name.getByRole("textbox").first();
  await box.fill("acme-half");
  // 作り直していないことを、要素そのものが同じかで見る
  const before = (await box.elementHandle())!;
  for (const width of [900, 1280, 360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.locator(".nd-panels")).toHaveCount(paneled({ width }) ? 1 : 0);
    await expect(box, `${width}`).toBeVisible();
    await expect(box, `${width}`).toHaveValue("acme-half");
    await expect(box, `${width}`).toBeFocused();
    expect(await box.evaluate((element, old) => element === old, before), `${width}`).toBe(true);
    await expect(page.locator("main")).toHaveCount(1);
  }
  await expect.poll(() => groups(page)).toEqual([["session"], ["chat", "settings"]]);
  await tab(page, "chat").click();
  await expect.poll(() => pathOf(page)).toBe(chatPath);
  await expect(conversation(page)).toBeVisible();
});
