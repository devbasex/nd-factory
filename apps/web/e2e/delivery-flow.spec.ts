import AxeBuilder from "@axe-core/playwright";
import type { DeliveryFlow, SessionQueue } from "@nd-factory/contracts/rows/local";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 進捗のパネルの「開発の流れ」のカード（#1834）の配置。出す文と、値を出せないときの表示は test/delivery-flow.test.tsx、
// 値の取り方は apps/nd-runtime/test/delivery-flow.test.ts が確かめる

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const WORSE: DeliveryFlow = {
  kind: "measured",
  repo: "acme/web",
  week: "2026-W52",
  compared_with: "2026-W51",
  merged: 18,
  pr_to_merge_seconds: 7200,
  pr_to_merge_change: 1500,
  reverted: 2,
  reverted_change: -1,
  worse: true,
  grown: { wait: "ci", seconds: 1200 },
};

const card = (page: Page) => page.getByRole("complementary", { name: "進捗" }).getByRole("region", { name: "開発の流れ" });

/** 進捗のパネルを開き、カードを開く前の様子で返す */
async function open(page: Page): Promise<void> {
  const queue: SessionQueue = { status_version: "1", state: "running", concurrency: 1, running: 0, items: [], runs: [], delivery_flows: [WORSE] };
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", state: { kind: "waiting", at: new Date().toISOString() } }) });
  world.replies["session_queues.list"] = listOf([{ machine_id: MACHINE, session_id: SES, received_at: new Date().toISOString(), queue }]);
  pushLines(world, [humanLine(0)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  await expect(card(page)).toBeVisible();
}

test("2 つの指標が、同じ大きさで横に並び、幅からはみ出さない", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "いちばん狭い幅だけで見る");
  await page.emulateMedia({ colorScheme: "dark" });
  await open(page);
  await card(page).locator("summary").click();
  const boxes = [];
  for (const part of ["flow-pr-to-merge", "flow-reverted"]) {
    const one = card(page).locator(`[data-part="${part}"]`);
    await one.scrollIntoViewIfNeeded();
    await expect(one).toBeInViewport({ ratio: 1 });
    boxes.push((await one.boundingBox())!);
  }
  // 片方だけが目立たない
  expect(boxes[0]!.width).toBeCloseTo(boxes[1]!.width, 0);
  expect(boxes[1]!.x).toBeGreaterThanOrEqual(boxes[0]!.x + boxes[0]!.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).include('[data-card="flow"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
});
