import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { paneled } from "./support/panel.ts";

// 待機モード（#1568。docs/nd-factory/detail/session-restarts.md の「待機モード」の「フロント」）。セッションが待機モードにいる間は、
// 会話の見出しの下の進捗の帯と、左の一覧の行に出す。押すものは置かず、文を送れば戻ることを添える

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e568";
const READ = { timeout: 15_000 };

// フロントは当日の時刻だけを短く出し、前の日の時刻には日付を添える。日付の変わり目に打っても結果が変わらないように、ブラウザーの時計を日本時間の昼に合わせる
const NOW = new Date("2026-12-22T12:00:00+09:00");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();
const container = (over: object = {}) =>
  listOf([
    { machine_id: MACHINE, session_id: SES, project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000b001", repository: "acme/web", branch: "main", name: null, state: "running", step: null, problem: null, unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: ago(9000), updated_at: ago(9000), ...over },
  ]);
const queue = listOf([{ machine_id: MACHINE, session_id: SES, received_at: ago(60), queue: { status_version: "1", state: null, concurrency: 2, running: 0, items: [], runs: [] } }]);

const band = (page: Page) => page.locator('[data-part="queue-band"]');
const standby = (page: Page) => band(page).locator('[data-group="standby"]');
const rowState = (page: Page) => page.locator('[data-local-session="claude-1"] [data-part="container-state"]');

test("待機モードの間は、進捗の帯に入った時刻と、文を送れば戻ることが出て、一覧の行にも出る。押すものは置かない。戻ると消える", async ({ page }) => {
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1", state: { kind: "waiting", at: ago(0) } }) });
  world.replies["session_containers.list"] = container({ standby_at: ago(600) });
  world.replies["session_queues.list"] = queue;
  pushLines(world, [humanLine(1)]);
  await page.clock.install({ time: NOW });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 1");

  await expect(standby(page)).toContainText("待機モード（11:50 から）", READ);
  await expect(standby(page)).toContainText("メッセージを送ると、見張りとバトラーが戻ります");
  await expect(standby(page)).toBeVisible();
  // 押すものは置かない（帯を開くリンクのほかに、待機モードの操作が無い）
  await expect(standby(page).locator("button, a")).toHaveCount(0);
  // 実行の無いことも出し続ける
  await expect(band(page).locator('[data-group="none"]')).toHaveText("実行はありません");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).include('[data-part="queue-band"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  if (paneled(page.viewportSize()!)) await expect(rowState(page)).toHaveText("待機モード", READ);

  // 人が文を送って戻ると、API が standby_at を外す
  world.replies["session_containers.list"] = container();
  await expect(standby(page)).toHaveCount(0, READ);
  if (paneled(page.viewportSize()!)) await expect(rowState(page)).toHaveCount(0);
});

test("止まったセッションでは、待機モードの印が行に残っていても出さない", async ({ page }) => {
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, place_state: "stopped", session_id: "claude-1", state: { kind: "ended", at: ago(0) } }) });
  world.replies["session_containers.list"] = container({ state: "stopped", standby_at: ago(600) });
  world.replies["session_queues.list"] = queue;
  pushLines(world, [humanLine(1)]);
  await page.clock.install({ time: NOW });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 1");
  await expect(standby(page)).toHaveCount(0);
});
