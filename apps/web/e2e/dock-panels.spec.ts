import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { type LocalWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { layoutTab, waitingRows } from "./support/panel.ts";
import { FIRST, IDS, MERGE_TITLE, OPEN, twoSessions } from "./support/waiting-world.ts";

// 承認待ちの一覧・詳細と、進捗・実行の詳細の並べ方（docs/nd-factory/detail/panel-layout.md の「進捗と承認待ちの詳細」、docs/nd-factory/panel-layout-waiting.md）。
// 幅ごとの並び・はみ出し・見える所だけを見る。タブの入れ替わりと固定・URL・書きかけ・読み直し・答えた後の表示は test/waiting-app.test.tsx、答える流れは approvals.spec.ts が見る

async function open(page: Page, path: string, world: LocalWorld = twoSessions()): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
}

const detail = (page: Page) => page.locator('main [data-part="detail"], [data-panel-host="waiting"] [data-part="detail"]').filter({ visible: true });
const flow = (page: Page) => page.locator("main .nd-chat-flow");
const bell = (page: Page) => page.locator('.nd-header [data-nav="waiting"]');
const mergeRow = (page: Page) => waitingRows(page).filter({ hasText: MERGE_TITLE });
const groupOf = (page: Page, kind: string) => page.locator(`.dv-groupview:has([data-layout-panel^="${kind}"])`);
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
// その組の「⋯」の操作を選ぶ
async function choose(page: Page, kind: string, control: string): Promise<void> {
  await groupOf(page, kind).locator(".nd-layout-menu > .nd-menu-button").click();
  await groupOf(page, kind).locator(`[data-control="${control}"]`).click();
}

test("会話を見たままサイドバーに一覧を出し、行も、狭いサブペインへ動かした詳細も、横へはみ出さない。ほかの組を最大化していても、ベルで一覧を見せる", async ({ page }) => {
  test.skip(page.viewportSize()!.width !== 1280, "PC の幅だけで見る");
  await open(page, FIRST);
  await bell(page).click();
  await expect(waitingRows(page)).toHaveCount(OPEN.length);
  await expect(flow(page)).toBeVisible();
  const overflow = (selector: string) => page.locator(selector).evaluate((e) => e.scrollWidth - e.clientWidth);
  expect(await overflow(".nd-side-approvals")).toBeLessThanOrEqual(0);

  await mergeRow(page).getByRole("link").click();
  await expect(detail(page)).toBeFocused();
  await choose(page, "waiting", "move-to-sub");
  await expect(flow(page)).toBeVisible();
  await expect(detail(page)).toBeVisible();
  expect(await overflow('.nd-panels [data-panel-host="waiting"] .nd-body')).toBeLessThanOrEqual(0);
  expect(await smallTargets(page)).toEqual([]);
  const { violations } = await new AxeBuilder({ page }).include(".nd-frame").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);

  await layoutTab(page, "chat").click();
  for (const folded of [false, true]) {
    if (folded) await page.keyboard.press("Control+b");
    await choose(page, "chat:", "maximize");
    await expect(waitingRows(page).first()).not.toBeInViewport();
    await bell(page).click();
    await expect(waitingRows(page).first()).toBeInViewport();
    await expect(flow(page)).toBeVisible();
  }
});

// 狭い幅の一覧と詳細（docs/nd-factory/panel-layout-waiting.md の「狭い幅の承認待ち」、#2110）
const backTo = (page: Page, name: string) => page.locator("main").getByRole("link", { name, exact: true });
// リンクが、見出しと同じ行の左にあるか
async function expectLeftOf(page: Page, name: string, heading: string): Promise<void> {
  const [link, title] = [(await backTo(page, name).boundingBox())!, (await page.locator("main").locator(heading).first().boundingBox())!];
  expect(link.x + link.width).toBeLessThanOrEqual(title.x);
  expect(Math.min(link.y + link.height, title.y + title.height)).toBeGreaterThan(Math.max(link.y, title.y));
}

test("800 px では、一覧と詳細が 2 列に並び、ペインは増えない。広げると、動かしておいたサブペインに詳細が戻る", async ({ page }) => {
  test.skip(page.viewportSize()!.width !== 768, "タブレットの幅だけで見る");
  const panes = page.locator(".nd-panels .dv-groupview").filter({ visible: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, FIRST);
  await bell(page).click();
  await mergeRow(page).getByRole("link").click();
  await choose(page, "waiting", "move-to-sub");
  await layoutTab(page, "waiting").locator(".dv-default-tab-action").click();
  await expect(layoutTab(page, "waiting")).toHaveCount(0);

  await page.setViewportSize({ width: 800, height: 800 });
  await expect(panes).toHaveCount(2);
  await mergeRow(page).getByRole("link").click();
  await expect(detail(page)).toBeVisible();
  await expect(panes).toHaveCount(2);
  const [list, shown] = [(await page.locator(".nd-side-approvals").boundingBox())!, (await detail(page).boundingBox())!];
  expect(shown.x).toBeGreaterThanOrEqual(list.x + list.width - 1);
  expect(await fits(page)).toBe(true);
  // 一覧が見えているので、戻るリンクは出さない
  await expect(backTo(page, "一覧へ戻る")).toHaveCount(0);

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(groupOf(page, "waiting").locator('[data-layout-tab="progress"]')).toHaveCount(1);
  await expect(groupOf(page, "waiting").locator('[data-layout-tab="chat"]')).toHaveCount(0);
});

test("スマートフォンの幅では、詳細と実行の詳細の戻るリンクが見出しの左に並び、下端の帯は 3 つのまま、はみ出さない", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "スマートフォンの幅だけで見る");
  const expectLaidOut = async () => {
    await expect(page.locator(".nd-band > *").filter({ visible: true })).toHaveCount(3);
    expect(await smallTargets(page)).toEqual([]);
    expect(await fits(page)).toBe(true);
  };
  await open(page, FIRST);
  await bell(page).click();
  await mergeRow(page).getByRole("link").click();
  await expect(page).toHaveURL(`/approvals?item=approval%3A${IDS.approval}`);
  await expect(mergeRow(page)).toBeHidden();
  await expectLeftOf(page, "一覧へ戻る", '[data-part="detail-head"]');
  await expectLaidOut();
  await backTo(page, "一覧へ戻る").click();
  await expect(waitingRows(page).first()).toBeVisible();
  await expectLaidOut();

  await page.goto(`${FIRST}?panel=run&repo=-&issue=569`);
  await expectLeftOf(page, "進捗へ戻る", '[data-part="run-detail"] h3');
  expect(await smallTargets(page)).toEqual([]);
  expect(await fits(page)).toBe(true);
});
