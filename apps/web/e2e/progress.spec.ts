import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { stubUpdateWaiting } from "./support/update-waiting.ts";

// 会話のどこを見ていても見える、ndf run と ndf supervisor の進み（#761）。広い幅は右のパネル、狭い幅は上に留めた帯で確かめる

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const LABELS = ["設計を読む", "コードを書く", "検査する", "PR を作る"];

// キューを使わず ndf run だけを流したセッション。at は今の工程の位置。null なら、工程ごとの経過を返さない前の NDF
const runOnly = (at: number | null) => ({
  machine_id: MACHINE,
  session_id: SES,
  queue: {
    status_version: "none",
    state: null,
    concurrency: null,
    running: null,
    items: [],
    runs: [
      {
        repo: "-",
        issue: 569,
        title: "一覧の並び順を直す",
        result: "running",
        step: `step-${at ?? 2}`,
        reason: null,
        pr: null,
        usd: 0.5,
        ...(at === null ? {} : { tokens: { used: 1_800_000, cache_read: 42_000_000 } }),
        started_at: new Date(Date.now() - 12.5 * 60_000).toISOString(),
        updated_at: new Date().toISOString(),
        steps: at === null ? null : LABELS.map((label, i) => ({ id: `step-${i + 1}`, label, state: i + 1 < at ? "done" : i + 1 === at ? "running" : "pending", seconds: null, retries: 0, output: null })),
      },
    ],
  },
  received_at: new Date().toISOString(),
});

const band = (page: Page) => page.locator('[data-part="queue-band"]');
const panel = (page: Page) => page.getByRole("complementary", { name: "進捗" });
const row = (page: Page) => panel(page).locator('[data-entry="-/#569"]');
const isWide = (page: Page) => page.viewportSize()!.width >= 1024;

async function open(page: Page, at: number | null): Promise<LocalWorld> {
  if (isWide(page)) await page.setViewportSize({ width: 1440, height: 900 });
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1", state: { kind: "working", at: new Date().toISOString() } }) });
  world.replies["session_queues.list"] = listOf([runOnly(at)]);
  pushLines(world, Array.from({ length: 40 }, (_, i) => humanLine(i, "。長い発言です".repeat(20))));
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 39");
  return world;
}

test("会話の末尾を見ている状態で、実行中の件数と今の工程が見え、工程が進むと操作なしで変わる", async ({ page }) => {
  const world = await open(page, 2);
  await expect(band(page)).toContainText("実行中 1");
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(1000);
  const step = isWide(page) ? row(page).locator('[data-part="run-progress"]') : band(page).locator('[data-part="band-step"]');
  await expect(step).toContainText("コードを書く");
  await expect(step).toContainText("2 / 4");
  await expect(step).toBeInViewport({ ratio: 1 });
  await expect(band(page).locator('[data-group="running"]')).toBeInViewport({ ratio: 1 });
  if (isWide(page)) await expect(panel(page).locator('section[data-group="running"] h3')).toContainText("実行中 1");
  else await expect(panel(page)).toHaveCount(0);
  // 上に留めた帯が、アプリの見出しの下に隠れていない
  const hit = await band(page).evaluate((el) => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  });
  expect(hit).toBe(true);
  // 帯の横から、下を流れる会話が透けない
  const widths = await band(page).evaluate((el) => [el.getBoundingClientRect().width, el.closest(".nd-local-main")!.getBoundingClientRect().width]);
  expect(widths[0]).toBe(widths[1]);
  if (page.viewportSize()!.width < 640) {
    expect((await band(page).boundingBox())!.height).toBeLessThanOrEqual(56);
    // 今の工程は、欠けずに読める
    expect(await step.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="queue-band"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);

  world.replies["session_queues.list"] = listOf([runOnly(3)]);
  await expect(step).toContainText("検査する", { timeout: 15_000 });
  await expect(step).toContainText("3 / 4");
});

for (const [name, at, label] of [["今の NDF", 2, "コードを書く"], ["工程ごとの経過を返さない前の NDF", null, "step-2"]] as const) {
  test(`ndf run だけを流したセッションで、題・工程・経過時間が出る（${name}）`, async ({ page }) => {
    await open(page, at);
    if (!isWide(page)) await band(page).click();
    await expect(row(page)).toContainText("#569");
    await expect(row(page)).toContainText("一覧の並び順を直す");
    await expect(row(page)).toContainText(`今の工程: ${label}`);
    await expect(row(page)).toContainText("経過 12 分");
    expect((await new AxeBuilder({ page }).include(".nd-panel").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
    await row(page).getByRole("link").click();
    const detail = page.getByRole("complementary", { name: "実行の詳細" });
    await expect(detail).toContainText("一覧の並び順を直す");
    // トークン量を出し、返さない前の NDF では欄が無い。API 換算のドルはどちらにも出ない（#884）
    await expect(detail.locator('[data-part="run-tokens"]')).toHaveText(at === null ? [] : ["1.8M トークン（ほかにキャッシュの読み取り 42M）"]);
    await expect(detail).not.toContainText("$");
  });
}

test("右のパネルを閉じると、読み直しても閉じたままで、帯からもう一度開ける", async ({ page }) => {
  test.skip(!isWide(page), "初めから開くのは、会話の横に並ぶ幅だけ");
  await open(page, 2);
  await panel(page).getByRole("button", { name: "閉じる" }).click();
  await expect(panel(page)).toHaveCount(0);
  await page.reload();
  await expect(band(page)).toContainText("実行中 1");
  await expect(panel(page)).toHaveCount(0);
  await band(page).click();
  await expect(row(page)).toBeVisible();
  await panel(page).getByRole("button", { name: "閉じる" }).click();
  await band(page).click();
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(row(page)).toBeVisible();
});

test("古い版の知らせが留まっている間も、会話の末尾で、進捗の帯が知らせのすぐ下に見える（#760）", async ({ page }) => {
  const world = await open(page, 2);
  await stubUpdateWaiting(page);
  // この版では読めない応答を返す
  world.replies["local_inputs.list"] = { unexpected: true };
  await page.reload();
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 39");
  await expect(page.locator(".nd-update")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(1000);
  const edges = () =>
    page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      return [box(".nd-header").top, box(".nd-update").top - box(".nd-header").bottom, box(".nd-queue-band").top - box(".nd-update").bottom].map(Math.round);
    });
  await expect.poll(edges).toEqual([0, 0, 0]);
});
