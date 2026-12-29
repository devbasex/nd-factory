import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, machineRow, newWorld, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { layoutTab } from "./support/panel.ts";

// システムメッセージの履歴のパネルとページ（#2783。docs/nd-factory/detail/system-messages.md の「システムメッセージの履歴」）。
// 履歴の行と見出しがトーストに隠れないことと、はみ出しを幅ごとに見る。並び・絞り込みは単体テスト（message-history-panel）、
// 入口・件数・開く場所・「ほか N 件」は、フロントの全体を描く単体テスト（talk-app）が見る

const at = new Date().toISOString();
/** 対処の要る知らせを 4 件重ねる */
const MANY = { collector_state: "docker_unavailable", quota_state: "storage_full", paused: true, response_unverified_at: at };

function worldOf(): LocalWorld {
  return newWorld({
    machine: machineRow(MANY),
    session: sessionRow(),
    replies: { "projects.list": listOf([]), "teams.list": listOf([]), "feature_flags.get": { ok: true, item: { flags: [{ name: "message_history", on: true }] } } },
  });
}

const toasts = (page: Page) => page.getByRole("region", { name: "システムメッセージ", exact: true });
const history = (page: Page) => page.locator(".nd-history");
const row = (page: Page, kind: string) => history(page).locator(`[data-message="${kind}"]`);
const tab = (page: Page) => layoutTab(page, "messages");

async function open(page: Page): Promise<void> {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, worldOf());
  await signIn(page, urlOf());
  await expect(toasts(page)).toBeVisible({ timeout: 15_000 });
}

async function openByCommand(page: Page): Promise<void> {
  await page.locator('[data-nav="search"]').click();
  await page.locator('.nd-search [role="combobox"]').fill("履歴");
  await page.locator('[data-candidate="action:messages"]').click();
}

async function openByMenu(page: Page): Promise<void> {
  await page.locator(".nd-account > button").click();
  await page.locator('[data-account="messages"]').click();
}

const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function expectAccessible(page: Page, scope: string): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).include(scope).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  expect(await fits(page)).toBe(true);
}

/** 末尾まで送ると、最後の行がトーストより上に出るか */
async function lastRowClears(page: Page): Promise<boolean> {
  const last = history(page).locator(".nd-history-row").last();
  await history(page).evaluate((element) => {
    const body = element.closest(".nd-body")!;
    body.scrollTop = body.scrollHeight;
  });
  const [rowBox, toastBox] = [(await last.boundingBox())!, (await toasts(page).boundingBox())!];
  return rowBox.y + rowBox.height <= toastBox.y || rowBox.x + rowBox.width <= toastBox.x;
}

test("PC の幅と 800 px では、検索とコマンドから開いた履歴のタブへフォーカスが移り、最後の行までトーストに隠れずに読める", async ({ page }) => {
  await open(page);
  await openByCommand(page);
  await expect(row(page, "collector")).toBeVisible();
  await expect(tab(page)).toBeFocused();
  await expectAccessible(page, ".nd-history");
  for (const width of [1280, 800]) {
    await page.setViewportSize({ width, height: 800 });
    await tab(page).click();
    await expect(toasts(page)).toBeVisible();
    await expect.poll(() => lastRowClears(page), `${width} px`).toBe(true);
    await expect.poll(() => smallTargets(page), `${width} px`).toEqual([]);
    expect(await fits(page), `${width} px`).toBe(true);
  }
});

test("390 px のページでは、見出しがトーストより下に出る", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await openByMenu(page);
  await expect(row(page, "collector")).toBeVisible();
  await expect.poll(async () => {
    const [top, stack] = [(await page.locator(".nd-history-head").boundingBox())!, (await toasts(page).boundingBox())!];
    return top.y >= stack.y + stack.height;
  }).toBe(true);
  await expect.poll(() => smallTargets(page)).toEqual([]);
  await expectAccessible(page, ".nd-history-page");
});
