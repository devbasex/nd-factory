import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { closePanel } from "./support/panel.ts";

// 会話の末尾の、動いていることを示す 1 行（#762）。どの状態で何を出すかは、単体テスト（session-activity・session-activity-view）が見る

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const READ = { timeout: 15_000 };

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const SESSION = sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1", last_chunk_at: ago(540), state: { kind: "waiting", at: ago(0) } });

const run = (issue: number, result: string) => ({
  repo: "acme", issue, title: null, result, step: "check", reason: null, pr: null, usd: 0.5, started_at: ago(603), updated_at: ago(300),
  steps: [{ id: "check", label: "検査", state: "running", seconds: null, retries: 0, output: null }],
});
const queueOf = (result: string) =>
  listOf([{ machine_id: MACHINE, session_id: SES, received_at: ago(540), queue: { status_version: "1", state: null, concurrency: null, running: null, items: [], runs: [run(569, result), run(976, result)] } }]);
const containers = listOf([
  { machine_id: MACHINE, session_id: SES, project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000b001", repository: "acme/web", branch: "main", name: null, state: "running", step: null, problem: null, unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: ago(9000), updated_at: ago(9000) },
]);

const activity = (page: Page) => page.locator(".nd-activity");
const spoken = (page: Page) => page.locator('[data-part="activity-status"]');
const rowMark = (page: Page) => page.locator('[data-local-session="claude-1"] [data-part="moving"]');
// 動いている印が、実際に動いているか
const animated = (page: Page) => activity(page).locator(".nd-moving").evaluate((el) => el.getAnimations().some((a) => a.playState === "running"));

async function open(page: Page, over: Partial<LocalWorld>): Promise<LocalWorld> {
  const world = newWorld({ session: SESSION, ...over });
  world.replies["session_containers.list"] = containers;
  pushLines(world, [humanLine(1)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 1");
  return world;
}

test("会話に新しい行が無くても、裏の ndf run の数と経過時間が出続け、押すと進捗が開く。終わると消える", async ({ page }) => {
  const world = await open(page, { replies: { "session_queues.list": queueOf("running") } });
  await expect(activity(page)).toContainText(/裏で作業中（2 件・10 分 \d+ 秒）/);
  expect(await animated(page)).toBe(true);
  // 動きを減らす設定では、印を動かさない
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await animated(page)).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include(".nd-activity").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  await expect(rowMark(page)).toBeVisible(READ);
  await activity(page).getByRole("link").click();
  await expect(page).toHaveURL(/panel=queue/);
  await expect(page.getByRole("complementary", { name: "進捗" })).toContainText("#569");
  await closePanel(page);

  world.replies["session_queues.list"] = queueOf("done");
  await expect(activity(page)).toHaveCount(0, READ);
  await expect(spoken(page)).toHaveText("作業が終わりました");
  await expect(rowMark(page)).toHaveCount(0, READ);
});
