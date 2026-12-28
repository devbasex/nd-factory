import AxeBuilder from "@axe-core/playwright";
import type { DeliveryFlow, SessionQueue } from "@nd-factory/contracts/rows/local";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 進捗のパネルの「開発の流れ」のカード（#1834）。PC とスマートフォンの幅で、2 つの指標が対で出ることと、値を出せないときの表示を確かめる。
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

/** 進捗のパネルを開き、カードを開く前の様子で返す。planned が偽なら、計画も実行も無いセッション */
async function open(page: Page, flows: DeliveryFlow[] | undefined, planned = true): Promise<void> {
  const item = { kind: "issue", repo: "web", name: "#11", result: "queued", reason: null, title: "一覧を直す", position: 1, waits: null };
  const queue: SessionQueue = { status_version: "1", state: planned ? "running" : null, concurrency: 1, running: 0, items: planned ? [item] : [], runs: [], ...(flows === undefined ? {} : { delivery_flows: flows }) };
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", state: { kind: "waiting", at: new Date().toISOString() } }) });
  world.replies["session_queues.list"] = listOf([{ machine_id: MACHINE, session_id: SES, received_at: new Date().toISOString(), queue }]);
  pushLines(world, [humanLine(0)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  await expect(card(page)).toBeVisible();
}

test("2 つの指標が、前の週との差と一緒に対で並んで見え、悪くなった週は増えた待ちを 1 つ出す", async ({ page }) => {
  await open(page, [WORSE, { ...WORSE, repo: "acme/api", worse: false, pr_to_merge_change: 0, reverted: 0, reverted_change: 0, grown: null }]);
  // 閉じたままでも、悪くなったことは分かる
  await expect(card(page).locator("summary")).toContainText("前の週より悪化");
  await expect(card(page).locator(".nd-flow").first()).toBeHidden();
  await card(page).locator("summary").click();
  const web = card(page).locator('[data-flow="acme/web"]');
  await expect(web).toContainText("2026/12/21 からの週（UTC）、マージ 18 件");
  await expect(web.locator('[data-part="flow-pr-to-merge"]')).toContainText(/2 時間 0 分.*2026\/12\/14 からの週より 25 分 0 秒 増/);
  await expect(web.locator('[data-part="flow-reverted"]')).toContainText(/2 件.*2026\/12\/14 からの週より 1 件 減/);
  await expect(web.locator('[data-part="flow-grown"]')).toHaveText("いちばん増えた待ち: CI の待ち（1 件あたり平均 20 分 0 秒 増）");
  const api = card(page).locator('[data-flow="acme/api"]');
  await expect(api.locator('[data-part="flow-grown"]')).toHaveCount(0);
  for (const flow of [web, api]) {
    const boxes = [];
    for (const part of ["flow-pr-to-merge", "flow-reverted"]) {
      const one = flow.locator(`[data-part="${part}"]`);
      await one.scrollIntoViewIfNeeded();
      await expect(one).toBeInViewport({ ratio: 1 });
      boxes.push((await one.boundingBox())!);
    }
    // 同じ大きさで横に並ぶ。片方だけが目立たない
    expect(boxes[0]!.width).toBeCloseTo(boxes[1]!.width, 0);
    expect(boxes[1]!.x).toBeGreaterThanOrEqual(boxes[0]!.x + boxes[0]!.width);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).include('[data-card="flow"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
});

test("件数が足りない週は、2 つの値のどちらも出さずに理由を出す", async ({ page }) => {
  await open(page, [{ kind: "not_shown", repo: "acme/web", week: "2026-W52", reason: "few" }]);
  await card(page).locator("summary").click();
  await expect(card(page).locator('[data-part="flow-not-shown"]')).toHaveText("この週か前の週のマージの件数が少なく比べられないので、値を出していません");
  await expect(card(page).locator("dl")).toHaveCount(0);
  await expect(card(page).locator("summary")).not.toContainText("悪化");
});

for (const planned of [true, false]) {
  test(`集計をまだ受けていないことを出す（${planned ? "計画があるとき" : "計画も実行も無いとき"}）`, async ({ page }) => {
    await open(page, undefined, planned);
    await card(page).locator("summary").click();
    await expect(card(page).locator('[data-part="flow-waiting"]')).toContainText("集計をまだ受けていません");
    await expect(card(page).locator("dl")).toHaveCount(0);
  });
}
