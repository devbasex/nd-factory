import { expect, type Page, test } from "@playwright/test";
import { longTaskCpuMs, TASK_CATEGORIES } from "./support/long-tasks.ts";
import { humanLine, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 会話を 4 つ並べたときの描く時間（docs/nd-factory/panel-layout.md の「まだ確かめていないこと」、#1644）。
// 4 つの会話（それぞれ 150 発言）を横に並べた配置を覚えさせ、読み直してから 4 つの会話の最新の発言がすべて出るまでの時間を、
// 1 つの会話だけを開いた配置を読み直したときの時間と比べる。あわせて、4 つを描く間のフロントの側のロングタスク（CPU を 50 ms 以上使うもの）の合計を測る。
// 上限を超えたら、見えている会話の数に上限を置く（設計の決まり）

const IDS = ["organizer-1", "organizer-2", "organizer-3", "organizer-4"] as const;
const TURNS = 150;
// 4 つを描く間のロングタスクの CPU の時間の上限（ミリ秒）。1 つの 30 MB の会話の上限（local-session-large.spec.ts）と同じにする。
// 1 つのときより遅れてよい時間（ミリ秒）は、作り物のサーバーが 4 つの会話の読み出しを返す時間の揺れ（測って 0〜1.6 秒）を含めて置く
const LONG_TASK_LIMIT_MS = 500;
const EXTRA_LIMIT_MS = 2500;

test.skip(({ viewport }) => viewport!.width < 1024, "パネルの配置で描く幅だけで見る");

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const listed = (page: Page, id: string) => page.locator(`.nd-sessions [data-local-session="${id}"]`).getByRole("link");
const groupOf = (page: Page, id: string) => page.locator(`.nd-panels .dv-groupview:has([data-layout-panel$="/${id}"])`);

/** 読み直してから、texts の発言がどれかの会話の流れにすべて出るまでのミリ秒（ページを読み始めてから）。出た時刻は、ページの中で描画ごとに見て取る */
async function shownAfterReload(page: Page, texts: readonly string[]): Promise<number> {
  await page.reload();
  const seen = await page.waitForFunction(
    (wanted) => {
      const flows = [...document.querySelectorAll("main .nd-chat-flow")].map((flow) => flow.textContent ?? "");
      return wanted.every((text) => flows.some((flow) => flow.includes(text))) ? performance.now() : null;
    },
    texts,
    { timeout: 30_000, polling: "raf" },
  );
  return Math.round((await seen.jsonValue())!);
}

/** 一覧で選んだ会話を、今の組から右の組へ分ける */
async function splitRight(page: Page, id: string): Promise<void> {
  await listed(page, id).click();
  await groupOf(page, id).locator(".nd-layout-menu > .nd-menu-button").click();
  await page.locator('.nd-layout-menu [data-control="split-right"]').click();
}

test("4 つの会話を並べた配置を読み直すと、1 つのときより上限の時間の内に 4 つの最新の発言が出て、ロングタスクが上限の内に収まる", async ({ browser, page }) => {
  test.setTimeout(120_000);
  // 4 つの会話の欄（それぞれ 464 px）とセッションの列が並ぶ幅
  await page.setViewportSize({ width: 2400, height: 900 });
  const world = newWorld({ others: IDS.slice(1).map((id, i) => sessionRow({ session_id: id, name: `acme-${i + 2}` })) });
  for (const [i, id] of IDS.entries()) {
    const lines = newWorld();
    pushLines(lines, Array.from({ length: TURNS }, (_, n) => humanLine(i * 1000 + n, "あ".repeat(200))));
    world.chunksOf[id] = lines.chunks;
  }
  const lastOf = IDS.map((_, i) => `発言 ${i * 1000 + TURNS - 1}`);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(page.locator("main .nd-chat-flow")).toContainText(lastOf[0]!);
  await page.locator('.nd-panels [data-layout-panel$="/organizer-1"]').dblclick();
  // 比べる 2 回とも、同じくトレースを取りながら測る（トレースの重さを両方に含める）
  await browser.startTracing(page, { categories: TASK_CATEGORIES });
  const one = await shownAfterReload(page, lastOf.slice(0, 1));
  await browser.stopTracing();
  for (const id of IDS.slice(1)) await splitRight(page, id);
  await expect(page.locator("main .nd-chat-flow")).toHaveCount(4);

  await browser.startTracing(page, { categories: TASK_CATEGORIES });
  const four = await shownAfterReload(page, lastOf);
  const longTasks = Math.round(longTaskCpuMs((await browser.stopTracing()).toString()));
  test.info().annotations.push({ type: "読み直してから出るまで（ms）: 1 つ・4 つ。4 つのロングタスク（ms）", description: `${one}・${four}。${longTasks}` });
  expect(four - one).toBeLessThan(EXTRA_LIMIT_MS);
  expect(longTasks).toBeLessThanOrEqual(LONG_TASK_LIMIT_MS);
});
