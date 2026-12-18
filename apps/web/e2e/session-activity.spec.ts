import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, machineRow, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { closePanel } from "./support/panel.ts";

// 会話の末尾の、動いていることを示す 1 行（#762）。6 つの状態と、知らせが途切れたとき・裏の作業が終わったときの変わり方

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const READ = { timeout: 15_000 };

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const session = (state: object, over: object = {}) =>
  sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1", last_chunk_at: ago(540), state: { kind: "waiting", at: ago(0), ...state }, ...over });

const run = (issue: number, result: string) => ({
  repo: "acme", issue, title: null, result, step: "check", reason: null, pr: null, usd: 0.5, started_at: ago(603), updated_at: ago(300),
  steps: [{ id: "check", label: "検査", state: "running", seconds: null, retries: 0, output: null }],
});
const queueOf = (result: string) =>
  listOf([{ machine_id: MACHINE, session_id: SES, received_at: ago(540), queue: { status_version: "1", state: null, concurrency: null, running: null, items: [], runs: [run(569, result), run(976, result)] } }]);
const containers = listOf([
  { machine_id: MACHINE, session_id: SES, project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000b001", repository: "acme/web", branch: "main", name: null, state: "running", step: null, problem: null, unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: ago(9000), updated_at: ago(9000) },
]);

const reply = (over: { tokens?: number; tool?: object; at: number }): string =>
  JSON.stringify({
    type: "assistant", uuid: `a-${over.at}`, timestamp: ago(over.at),
    message: { id: `m-${over.at}`, role: "assistant", model: "example-model", ...(over.tokens === undefined ? {} : { usage: { output_tokens: over.tokens } }), content: [over.tool ?? { type: "text", text: "見本の応答" }] },
  });

const activity = (page: Page) => page.locator(".nd-activity");
const mark = (page: Page) => activity(page).locator(".nd-moving");
const spoken = (page: Page) => page.locator('[data-part="activity-status"]');
const rowMark = (page: Page) => page.locator('[data-local-session="claude-1"] [data-part="moving"]');
// 動いている印が、実際に動いているか
const animated = (page: Page) => mark(page).evaluate((el) => el.getAnimations().some((a) => a.playState === "running"));

async function open(page: Page, state: object, lines: readonly string[] = [], over: Partial<LocalWorld> = {}): Promise<LocalWorld> {
  const world = newWorld({ session: session(state), ...over });
  world.replies["session_containers.list"] = containers;
  world.replies["session_queues.list"] ??= listOf([]);
  pushLines(world, [humanLine(1), ...lines]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 1");
  return world;
}

test("考えている間は、経過時間と token の数が出て、通信を増やさずに 1 秒ごとに進む", async ({ page }) => {
  const world = await open(page, { kind: "working", since: ago(14) }, [reply({ at: 5, tokens: 1024 })]);
  await expect(activity(page)).toContainText(/考えています…（\d+ 秒 · ↓ 1\.0k tokens）/);
  expect(await animated(page)).toBe(true);
  // 入力欄のすぐ上にある
  const [line, box] = [(await activity(page).boundingBox())!, (await page.locator(".nd-composer-box").boundingBox())!];
  expect(line.y + line.height).toBeLessThanOrEqual(box.y + 1);
  await expect(activity(page)).toBeInViewport({ ratio: 1 });
  const time = activity(page).locator('[data-part="activity-time"]');
  const before = await time.textContent();
  const names = new Set(world.calls.map((c) => c.name));
  await expect(time).not.toHaveText(before!);
  expect(world.calls.filter((c) => !names.has(c.name))).toEqual([]);
  // 読み上げは状態だけで、秒の進みを含めない
  await expect(spoken(page)).toHaveText("Claude が作業しています");
});

test("ツールを実行している間は、何を実行しているかと経過時間が出る", async ({ page }) => {
  await open(page, { kind: "working", since: ago(90) }, [reply({ at: 80, tool: { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test", description: "テスト" } } })]);
  await expect(activity(page)).toContainText(/テスト を実行しています…（1 分 \d+ 秒）/);
  expect(await animated(page)).toBe(true);
});

test("会話に新しい行が無くても、裏の ndf run の数と経過時間が出続け、押すと進捗が開く。終わると消える", async ({ page }) => {
  const world = await open(page, {}, [], { replies: { "session_queues.list": queueOf("running") } });
  await expect(activity(page)).toContainText(/裏で作業中（2 件・10 分 \d+ 秒）/);
  expect(await animated(page)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include(".nd-activity").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  if (page.viewportSize()!.width >= 1024) await expect(rowMark(page)).toBeVisible(READ);
  await activity(page).getByRole("link").click();
  await expect(page).toHaveURL(/panel=queue/);
  await expect(page.getByRole("complementary", { name: "進捗" })).toContainText("#569");
  await closePanel(page);

  world.replies["session_queues.list"] = queueOf("done");
  await expect(activity(page)).toHaveCount(0, READ);
  await expect(spoken(page)).toHaveText("作業が終わりました");
  await expect(rowMark(page)).toHaveCount(0, READ);
});

test("考えている間に裏の ndf run も動いていれば、1 行にまとめて出し、押すと進捗が開く", async ({ page }) => {
  await open(page, { kind: "working", since: ago(80) }, [reply({ at: 5, tokens: 1024 })], { replies: { "session_queues.list": queueOf("running") } });
  await expect(activity(page)).toContainText(/考えています…（1 分 \d+ 秒・裏で 2 件）/);
  await expect(activity(page)).toHaveCount(1);
  expect(await activity(page).locator('[data-part="activity-doing"]').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await activity(page).getByRole("link").click();
  await expect(page).toHaveURL(/panel=queue/);
});

test("背景のコマンドだけが残っている間も、裏で作業していると出て、一覧の行にも印が出る", async ({ page }) => {
  const world = await open(page, { background: { count: 2, since: ago(65) } });
  await expect(activity(page)).toContainText(/裏で作業中（2 件・1 分 \d+ 秒）/);
  if (page.viewportSize()!.width >= 1024) await expect(rowMark(page)).toBeVisible(READ);
  world.session = session({});
  await expect(activity(page)).toHaveCount(0, READ);
});

test("幅 360 で裏の作業の件数と時間が長くても、「裏で作業中」は省かれず 1 行に収まる（#993）", async ({ page }) => {
  if (page.viewportSize()!.width < 640) await page.setViewportSize({ width: 360, height: 780 });
  await open(page, { background: { count: 10, since: ago(12 * 3600 + 24 * 60) } });
  await expect(activity(page)).toContainText(/裏で作業中（10 件・12 時間 24 分）/);
  const doing = activity(page).locator('[data-part="activity-doing"]');
  await expect(doing).toHaveText("裏で作業中");
  expect(await doing.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  // 1 行に収まる
  expect((await activity(page).boundingBox())!.height).toBeLessThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("人の答えを待っている間は、上の帯だけで知らせ、押すと答える所へ進む", async ({ page }) => {
  const question = { questions: [{ question: "進めますか", header: "確認", multiSelect: false, options: [{ label: "はい", description: "進める" }] }] };
  await open(page, { kind: "asking" }, [reply({ at: 5, tool: { type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: question } })]);
  await expect(activity(page)).toHaveCount(0);
  await expect(spoken(page)).toHaveText("回答を待っています");
  await page.getByRole("link", { name: "回答待ち 1" }).click();
  await expect(page).toHaveURL(/\/approvals/);
});

test("PC からの知らせが途切れると、3 分で動きを止め、接続が切れたと出す", async ({ page }) => {
  await page.clock.install();
  // 動いている実行が届いたまま、状態を確かめた時刻が進まない
  const world = await open(page, {}, [], { replies: { "session_queues.list": queueOf("running") } });
  await expect(activity(page)).toContainText("裏で作業中");
  await page.clock.fastForward(170_000);
  await expect(activity(page)).toContainText("裏で作業中");
  await page.clock.fastForward(15_000);
  await expect(activity(page)).toHaveText("接続が切れています。最後に届いたのは 3 分前");
  await expect(mark(page)).toHaveCount(0);
  await expect(spoken(page)).toHaveText("接続が切れています");
  // 知らせが戻ると、また動く
  const now = await page.evaluate(() => Date.now());
  world.session = session({ at: new Date(now).toISOString() });
  await page.clock.runFor(12_000);
  await expect(activity(page)).toContainText("裏で作業中");
});

test("マシンとつながらなければ、最後に届いた時刻を出す", async ({ page }) => {
  await open(page, { at: ago(125) }, [], { machine: machineRow({ state: "offline", last_heartbeat_at: ago(125) }) });
  await expect(activity(page)).toHaveText("接続が切れています。最後に届いたのは 2 分前");
  await expect(mark(page)).toHaveCount(0);
});

test("次の指示を待っている間は、何も出さない", async ({ page }) => {
  await open(page, {});
  await expect(page.locator(".nd-composer textarea")).toBeVisible();
  await expect(activity(page)).toHaveCount(0);
  await expect(rowMark(page)).toHaveCount(0);
  await expect(spoken(page)).toHaveText("");
});

test("動きを減らす設定では、文と時間だけを出す", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, { kind: "working", since: ago(14) });
  await expect(activity(page)).toContainText(/考えています…（\d+ 秒）/);
  expect(await animated(page)).toBe(false);
});
