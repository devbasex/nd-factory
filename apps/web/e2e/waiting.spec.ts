import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { hiddenFocus, overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { showChat } from "./support/panel.ts";
import { handedToHuman } from "./support/handed.ts";
import { waitingList, waitingRows } from "./support/panel.ts";
import { readQueueRuns } from "./support/queue-runs.ts";

// 「承認待ち・問い合わせ」（#763）。2 つのセッションの、人の答えを待つものが 1 つの一覧に並び、会話を開かずに答えられる。
// 標準の質問・許可・ブラウザーでの承認のほかは、待つ間も会話が続く

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const DETAILS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => sample.item);
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const PROJECTS = (sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const TEAMS = (sampleOf("teams.list") as { normal: unknown[] }).normal[0];
const MERGE = DETAILS[2]!;
const ASK = DETAILS.find((item) => item["gate"] === "ask")!;
const [MERGE_ID, ASK_ID] = [String(MERGE["approval_id"]), String(ASK["approval_id"])];
const { machine_id: MACHINE, container_id: CONTAINER } = MERGE["place"] as { machine_id: string; container_id: string };
// 1 つ目は承認と `ndf ask` の質問を待つ会話、2 つ目は標準の質問などで止まっている会話
const FIRST = `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1`;
// フロントから始めたセッションのコンテナ。キューを持つのはこれだけ
const STARTED = "ses_01935b4e-7c2a-7d10-8f3e-00000000e763";
const SECOND = `/m/${MACHINE}/c/dev-2/sessions/second-1`;

const INPUT = { questions: [{ question: "請求書の一覧の並び順は", header: "並び順", multiSelect: false, options: [{ label: "新しい順" }, { label: "古い順" }] }] };
const QUESTION = `${localQuestionDigest(localQuestionsOf(INPUT))}-1767000000000`;
const asked = JSON.stringify({
  type: "assistant",
  uuid: "a-1",
  timestamp: "2026-01-02T00:00:01.000Z",
  message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: INPUT }] },
});

const first = (over: Row = {}): Row => sessionRow({ container_id: CONTAINER, place: { name: "dev" }, name: "acme-first", state: { kind: "asking", at: new Date().toISOString() }, ...over });
const second = (over: Row = {}): Row =>
  sessionRow({ container_id: "dev-2", place: { name: "dev-2" }, session_id: "second-1", name: "acme-second", status: { schema: 1, updated_at: new Date().toISOString(), workspace: { repository: "acme/web" } }, ...over });

// waiting は、答えるまで待っている依頼の ID。答えると外れる。shape は、一覧に返す依頼の行を変える
function worldOf(waiting: readonly string[], sessions: { first?: Row; second?: Row } = {}, shape: (row: Row) => Row = (row) => row): LocalWorld {
  const world = newWorld({ session: sessions.first ?? first(), others: [sessions.second ?? second()] });
  pushLines(world, [humanLine(1), asked]);
  const settled = () => world.calls.filter((c) => c.name === "approvals.answer").map((c) => String(c.item["approval_id"]));
  const open = () => waiting.filter((id) => !settled().includes(id));
  world.replies = {
    "teams.list": TEAMS,
    "projects.list": listOf(PROJECTS.filter((p) => p["project_id"] === MERGE["project_id"])),
    "session_queues.list": listOf([]),
    "notices.list": listOf([]),
    "approvals.answer": { ok: true, item: { approval_id: MERGE_ID } },
    "local_inputs.create": { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e763" } },
  };
  const latest = () => String(world.calls.findLast((c) => c.name === "approvals.get")?.item["approval_id"]);
  Object.defineProperty(world.replies, "approvals.list", { enumerable: true, get: () => listOf(ROWS.filter((row) => open().includes(String(row["approval_id"]))).map(shape)) });
  Object.defineProperty(world.replies, "approvals.get", {
    enumerable: true,
    get: () => {
      const detail = latest() === ASK_ID ? ASK : MERGE;
      const done = { state: "answered", delivery: "pending", answer: { word: "approved", reason: null, option: null, step: null, answered_by_name: "acme", answered_at: "2026-01-02T03:10:00.000Z" } };
      return { ok: true, item: settled().includes(latest()) ? { ...detail, ...done } : detail };
    },
  });
  return world;
}

async function open(page: Page, world: LocalWorld, path: string): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
}

const entry = (page: Page) => page.locator('[data-nav="waiting"]:visible');
const row = (page: Page, text: string) => waitingRows(page).filter({ hasText: text });
const detail = (page: Page) => page.locator('main [data-part="detail"]');

test("2 つのセッションの承認・質問・許可・失敗が、1 つの一覧に待ち始めた古い順に並び、会話を止めるものが分かる。種類で絞れる", async ({ page }) => {
  const at = "2026-01-02T05:00:00.000Z";
  const world = worldOf([MERGE_ID, ASK_ID], { second: second({ container_id: STARTED, open_questions: [QUESTION], state: { kind: "asking", at, terminal_waiting: true, terminal_waiting_since: at } }) });
  world.replies["session_containers.list"] = listOf([
    { machine_id: MACHINE, session_id: STARTED, project_id: MERGE["project_id"], repository: "acme/web", branch: null, name: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, state: "running", step: null, problem: null, unsaved: null, created_at: at, updated_at: at },
  ]);
  const failed = { repo: "web", issue: 12, result: "stopped", step: "test", reason: "テストが落ちた", pr: null, usd: 0.4, started_at: at, updated_at: "2026-01-02T06:00:00.000Z", steps: null };
  world.replies["session_queues.list"] = listOf([handedToHuman({ machine_id: MACHINE, session_id: STARTED, queue: { status_version: "1", state: null, concurrency: null, running: null, items: [], runs: [failed] }, received_at: at })]);
  await open(page, world, "/approvals");
  await expect(waitingRows(page)).toHaveCount(5);
  await expect(row(page, "acme-first")).toHaveCount(2);
  await expect(row(page, "acme-second")).toHaveCount(3);
  await expect(row(page, "請求の API の本番へのマージ")).toContainText("マージされません");
  await expect(row(page, "有料の検証環境を足すか")).toContainText("会話は続けられます");
  await expect(row(page, "請求書の一覧の並び順は")).toContainText("会話が止まります");
  await expect(row(page, "ターミナルでの選択")).toContainText("会話が止まります");
  await expect(row(page, "web#12")).toContainText("失敗");
  const since = await waitingRows(page).evaluateAll((all) => all.map((e) => Date.parse(e.querySelector("time")?.getAttribute("datetime") ?? "")));
  expect(since).toEqual([...since].sort((a, b) => a - b));
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  const tags = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
  expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations.map((v) => v.id)).toEqual([]);

  await page.getByLabel("種類で絞る").selectOption({ label: "質問" });
  await expect(waitingRows(page)).toHaveCount(2);

  // 失敗の行は、理由と実行の詳細へのリンクを出す
  await page.getByLabel("種類で絞る").selectOption("");
  // 詳細の先頭に、選んだ行と同じ印と問いを出し、どの行の詳細かが見て分かる（#1250）
  const question = (await row(page, "web#12").locator('[data-part="question"]').textContent())!;
  await row(page, "web#12").getByRole("link").click();
  await expect(detail(page)).toContainText("テストが落ちた");
  await expect(detail(page).locator('[data-part="detail-head"]')).toContainText(question);
  await expect(detail(page).locator('[data-part="detail-head"]')).toContainText("失敗");
  await expect(detail(page).getByRole("link", { name: "会話を開く" })).toHaveAttribute("href", `/m/${MACHINE}/c/${STARTED}/sessions/second-1`);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations.map((v) => v.id)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // 承認の依頼でも、資料の題より先に、選んだ行の問いを出す
  // 一覧と入れ替える幅だけ、一覧へ戻る（640 px 以上では一覧がサイドバーに見えている）
  const back = detail(page).getByRole("link", { name: "一覧に戻る" });
  if (page.viewportSize()!.width < 640) await back.click();
  else await expect(back).toHaveCount(0);
  await row(page, "請求の API の本番へのマージ").getByRole("link").click();
  await expect(detail(page).locator('[data-part="detail-head"]')).toContainText("請求の API の本番へのマージ");
});

// 止まった実行の対処（#865）。API の代わりに、操作の結果をコンテナの行に残す
const STOPPED_AT = "2026-01-02T06:00:00.000Z";
function haltedWorld(runs: Row[], over: Row = {}, items: Row[] = []): { world: LocalWorld; container: Row; runs: Row[]; items: Row[] } {
  const at = "2026-01-02T05:00:00.000Z";
  const world = worldOf([], { first: first({ state: { kind: "waiting", at } }), second: second({ container_id: STARTED, state: { kind: "waiting", at }, ...(over["state"] === "stopped" ? { place_state: "stopped" } : {}) }) });
  world.chunks = [];
  const container: Row = { machine_id: MACHINE, session_id: STARTED, project_id: MERGE["project_id"], repository: "acme/web", branch: null, name: null, short_id: null, repository_facts: null, consultation: null, state: "running", step: null, problem: null, unsaved: null, continued_run: null, dismissed_runs: [], dismissed_items: [], created_at: at, updated_at: at, ...over };
  Object.defineProperty(world.replies, "session_containers.list", { enumerable: true, get: () => listOf([container]) });
  Object.defineProperty(world.replies, "session_queues.list", { enumerable: true, configurable: true, get: () => listOf([handedToHuman({ machine_id: MACHINE, session_id: STARTED, queue: { status_version: "1", state: null, concurrency: null, running: null, items, runs }, received_at: at })]) });
  for (const name of ["session_runs.continue", "session_runs.dismiss", "session_queue_items.dismiss", "session_containers.resume"])
    Object.defineProperty(world.replies, name, {
      enumerable: true,
      get: () => {
        const sent = world.calls.findLast((c) => c.name === name)!.item;
        const shown = runs.find((run) => run["issue"] === sent["issue"]);
        if (name === "session_runs.continue") container["continued_run"] = { issue: sent["issue"], run_updated_at: sent["updated_at"], run_step: shown?.["step"] ?? null, run_reason: shown?.["reason"] ?? null, state: "starting", problem: null, at: new Date().toISOString() };
        if (name === "session_queue_items.dismiss") container["dismissed_items"] = [...(container["dismissed_items"] as Row[]), { repo: sent["repo"], name: sent["name"], reason: sent["reason"] }];
        if (name === "session_runs.dismiss") container["dismissed_runs"] = [...(container["dismissed_runs"] as Row[]), { issue: sent["issue"], until: sent["updated_at"] }];
        if (name === "session_containers.resume") container["state"] = "resuming";
        return { ok: true, item: container };
      },
    });
  return { world, container, runs, items };
}
const halted = (issue: number, over: Row = {}): Row => ({ repo: "-", issue, title: `作業 ${issue}`, result: "lost", step: "merge", reason: null, pr: 9, usd: 0.4, started_at: STOPPED_AT, updated_at: STOPPED_AT, steps: null, ...over });
const fits = async (page: Page) => {
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
};

for (const [kind, result] of [
  ["中断", "lost"],
  ["失敗", "stopped"],
] as const)
  test(`${kind}した実行を詳細から続きから実行でき、始まるまでと始められなかった理由が同じ所に出る（#865）`, async ({ page }) => {
    // 10 秒ごとの受信を 3 回待つ
    test.setTimeout(90_000);
    const { world, container, runs } = haltedWorld([halted(12, { result, reason: result === "stopped" ? "テストが落ちた" : null })]);
    await open(page, world, "/approvals");
    await expect(row(page, "#12")).toContainText(kind);
    await row(page, "#12").getByRole("link").click();
    const go = detail(page).getByRole("button", { name: "続きから実行" });
    await expect(go).toBeVisible();
    await fits(page);
    await go.click();
    await expect(detail(page)).toContainText("PC で続きを始めています");
    await expect(go).toHaveCount(0);
    expect(world.calls.filter((c) => c.name === "session_runs.continue").map((c) => c.item)).toMatchObject([{ machine_id: MACHINE, session_id: STARTED, issue: 12, updated_at: STOPPED_AT }]);

    Object.assign(container["continued_run"] as Row, { state: "failed", problem: { code: "run_not_started", text: "tmux: command not found" } });
    await expect(detail(page).getByRole("alert")).toContainText("tmux: command not found", { timeout: 15_000 });
    await fits(page);
    // やり直して動き始めれば、対処を待つものでなくなる
    await go.click();
    await expect(detail(page)).toContainText("PC で続きを始めています");
    Object.assign(container["continued_run"] as Row, { state: "started" });
    await expect(detail(page)).toContainText("続きの実行を始めました", { timeout: 15_000 });
    Object.assign(runs[0]!, { result: "running", updated_at: new Date().toISOString() });
    await expect(waitingRows(page)).toHaveCount(0, { timeout: 15_000 });
    await expect(entry(page).locator("[data-count]")).toHaveCount(0);
  });

test("一覧から削除すると、一覧・入口の件数・会話の要対応の全部から消え、ほかの端末でも消えたまま。もう一度動いて止まるとまた出る（#865）", async ({ page, browser }) => {
  const { world, runs } = haltedWorld([halted(12)]);
  await open(page, world, "/approvals");
  const bell = entry(page).locator("[data-count]");
  await expect(bell).toHaveText("1");
  await expect(entry(page).locator("[data-count]")).toHaveText("1");
  await row(page, "#12").getByRole("link").click();
  await detail(page).getByRole("button", { name: "一覧から削除" }).click();
  await expect(waitingRows(page)).toHaveCount(0);
  await expect(bell).toHaveCount(0, { timeout: 15_000 });
  await expect(entry(page).locator("[data-count]")).toHaveCount(0);

  const other = await browser.newContext({ viewport: page.viewportSize()!, locale: "ja-JP", serviceWorkers: "block" });
  const second = await other.newPage();
  await open(second, world, SECOND.replace("dev-2", STARTED));
  await expect(second.locator(".nd-local-top")).not.toContainText("要対応");
  await expect(second.locator('[data-nav="waiting"]:visible')).toHaveCount(1);
  await expect(second.locator('[data-nav="waiting"]:visible').locator("[data-count]")).toHaveCount(0);

  Object.assign(runs[0]!, { updated_at: "2026-01-02T08:00:00.000Z" });
  await expect(row(page, "#12")).toHaveCount(1, { timeout: 15_000 });
  await expect(bell).toHaveText("1");
  await expect(second.locator(".nd-local-top")).toContainText("要対応", { timeout: 15_000 });
  await other.close();
});

test("続きから実行した後にまた止まった実行には、そのことと時刻を出し、同じ工程・同じ理由なら会話に対処を頼むを主のボタンにする（#974）", async ({ page }) => {
  // 10 秒ごとの受信を待つ
  test.setTimeout(60_000);
  const { world, container, runs } = haltedWorld([halted(12, { result: "stopped", step: "check", reason: "gitleaks が無い" })]);
  await open(page, world, "/approvals");
  await row(page, "#12").getByRole("link").click();
  await detail(page).getByRole("button", { name: "続きから実行" }).click();
  await expect(detail(page)).toContainText("PC で続きを始めています");
  // 続きが動いてから、同じ所でまた止まった
  Object.assign(container["continued_run"] as Row, { state: "started" });
  Object.assign(runs[0]!, { updated_at: "2026-01-02T07:00:00.000Z" });
  const again = detail(page).locator('[data-part="stopped-again"]');
  await expect(again).toContainText("続きから実行しましたが、また止まりました", { timeout: 15_000 });
  await expect(again.locator("time")).toHaveAttribute("datetime", "2026-01-02T07:00:00.000Z");
  await expect(again).toContainText("原因が残っています");
  await expect(detail(page).getByRole("button", { name: "会話に対処を頼む" })).toHaveAttribute("data-variant", "primary");
  await expect(detail(page).getByRole("button", { name: "続きから実行" })).toBeEnabled();
  await fits(page);
});

test("リリースの失敗は、止まった時刻と、会話に対処を頼む・対処済みにするを出す。対処済みにすると一覧と入口の件数から消え、理由の違う失敗はまた出る（#974）", async ({ page }) => {
  const reason = "本番のブランチを戻す PR が衝突した";
  const release: Row = { kind: "release", repo: "web", name: "patch", result: "stuck", reason, title: null, position: null, waits: null, since: "2026-01-01T09:30:00.000Z" };
  const { world, items } = haltedWorld([], {}, [release]);
  await open(page, world, "/approvals");
  const bell = entry(page).locator("[data-count]");
  await expect(bell).toHaveText("1");
  await expect(row(page, "patch")).not.toContainText("この一覧からは操作できません");
  await row(page, "patch").getByRole("link").click();
  await expect(detail(page).locator('[data-part="stopped-at"] time')).toHaveAttribute("datetime", "2026-01-01T09:30:00.000Z");
  await fits(page);
  await detail(page).getByRole("button", { name: "会話に対処を頼む" }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => String((c.item["answers"] as string[])[0]))).toEqual([expect.stringContaining(reason)]);
  await detail(page).getByRole("button", { name: "対処済みにする" }).click();
  await expect(waitingRows(page)).toHaveCount(0);
  await expect(bell).toHaveCount(0, { timeout: 15_000 });
  expect(world.calls.filter((c) => c.name === "session_queue_items.dismiss").map((c) => c.item)).toMatchObject([{ machine_id: MACHINE, session_id: STARTED, repo: "web", name: "patch", reason }]);

  Object.assign(items[0]!, { reason: "検査が落ちた" });
  await expect(row(page, "patch")).toHaveCount(1, { timeout: 15_000 });
  await expect(bell).toHaveText("1");
});

test("失敗は、種類によらず出た直後は一覧にも入口の件数にも出ず、捌く者が人へ回すと、人がすることと理由を添えて出る。認証切れは待たせずに再ログインとして出る（#1507）", async ({ page }) => {
  const now = new Date().toISOString();
  const item = (over: Row): Row => ({ kind: "issue", repo: "web", name: "#21", result: "stuck", reason: "検査が落ちた", title: null, position: null, waits: null, since: now, ...over });
  const run = (issue: number): Row => halted(issue, { repo: "web", result: "stopped", reason: "検査が落ちた", updated_at: now, since: now, settled: false });
  const items = [item({}), item({ name: "#22", result: "repeated" }), item({ kind: "release", name: "patch", reason: "公開できない" })];
  const { world } = haltedWorld([]);
  let queue: Row = { items, runs: [run(21), run(22), run(23)] };
  let escalated: Row[] = [];
  Object.defineProperty(world.replies, "session_queues.list", { enumerable: true, configurable: true, get: () => listOf([{ machine_id: MACHINE, session_id: STARTED, queue: { status_version: "1", state: "running", concurrency: null, running: null, ...queue }, received_at: now, asked: [], triager: "butler", escalated }]) });
  await open(page, world, "/approvals");
  const bell = entry(page).locator("[data-count]");
  await expect.poll(() => world.calls.filter((c) => c.name === "session_queues.list").length).toBeGreaterThan(0);
  await expect(waitingList(page).locator('[data-state="empty"]')).toBeVisible();
  await expect(waitingRows(page)).toHaveCount(0);
  await expect(bell).toHaveCount(0);

  queue = { ...queue, items: [...items, item({ kind: "auth", name: "claude", result: "auth_stopped", reason: "claude のログインが切れている" })] };
  await expect(waitingRows(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(waitingRows(page)).toContainText("再ログイン");
  await waitingRows(page).getByRole("link").click();
  await expect(detail(page)).toContainText("claude のログインが切れている");
  await expect(detail(page).getByRole("link", { name: "NDF の認証を開く" })).toHaveAttribute("href", /item=auth/);

  escalated = [{ repo: "web", name: "patch", reason: "公開できない", why: "公開の権限が無い", todo: "レジストリで権限を付ける", at: new Date().toISOString() }];
  await page.goto("/approvals");
  await expect(waitingRows(page)).toHaveCount(2);
  await expect(bell).toHaveText("2");
  await row(page, "patch").getByRole("link").click();
  await expect(detail(page).locator('[data-part="escalated-todo"]')).toHaveText("レジストリで権限を付ける");
  await expect(detail(page).locator('[data-part="escalated-why"]')).toHaveText("公開の権限が無い");
  await fits(page);
});

test("期限を過ぎただけの失敗は出ず、段を尽くして捌けなかった失敗だけが、捌けなかったことと経過を添えて出る（#1656）", async ({ page }) => {
  const now = Date.now();
  const iso = (ms: number) => new Date(now - ms).toISOString();
  const since = iso(3 * 3_600_000);
  const item = (over: Row): Row => ({ kind: "issue", repo: "web", name: "#21", result: "repeated", reason: "検査が落ちた", title: null, position: null, waits: null, since, ...over });
  const run = (issue: number): Row => halted(issue, { repo: "web", result: "stopped", reason: "検査が落ちた", updated_at: since, since, settled: false });
  const { world } = haltedWorld([]);
  const asks = [
    { at: iso(170 * 60_000), by: "butler" },
    { at: iso(160 * 60_000), by: "butler" },
    { at: iso(150 * 60_000), by: "organizer" },
  ];
  // 3 時間前に止まり、バトラーとオーガナイザーへ頼んだが直っていない 2 件。片方だけ API が段を尽くした印を書いた
  const asked = ["#21", "#22"].map((name) => ({ repo: "web", name, reason: "検査が落ちた", asks }));
  let escalated: Row[] = [];
  Object.defineProperty(world.replies, "session_queues.list", {
    enumerable: true,
    configurable: true,
    get: () => listOf([{ machine_id: MACHINE, session_id: STARTED, queue: { status_version: "1", state: "running", concurrency: null, running: null, items: [item({}), item({ name: "#22" })], runs: [run(21), run(22)] }, received_at: since, asked, triager: "butler", escalated }]),
  });
  await open(page, world, "/approvals");
  const bell = entry(page).locator("[data-count]");
  await expect.poll(() => world.calls.filter((c) => c.name === "session_queues.list").length).toBeGreaterThan(0);
  await expect(waitingList(page).locator('[data-state="empty"]')).toBeVisible();
  await expect(bell).toHaveCount(0);

  escalated = [{ repo: "web", name: "#21", reason: "検査が落ちた", why: "検査が落ちた", todo: "失敗の理由と実行の詳細を読み、続きから実行するか、一覧から削除してください", at: iso(130 * 60_000), kind: "unhandled", asks }];
  await page.goto("/approvals");
  await expect(waitingRows(page)).toHaveCount(1);
  await expect(bell).toHaveText("1");
  await row(page, "#21").getByRole("link").click();
  await expect(detail(page).locator('[data-part="escalated-unhandled"]')).toHaveText("バトラーとオーガナイザーへ頼みましたが、捌かれませんでした");
  await expect(detail(page).locator('[data-part="escalated-history"] li')).toHaveCount(3);
  await expect(detail(page).locator('[data-part="escalated-history"] li').last()).toContainText("オーガナイザーへ頼んだ");
  await expect(detail(page).locator('[data-part="escalated-todo"]')).toHaveText("失敗の理由と実行の詳細を読み、続きから実行するか、一覧から削除してください");
  await expect(detail(page).locator('[data-part="escalated-why"]')).toHaveText("検査が落ちた");
  await fits(page);
});

test("捌く会話が無いセッションの失敗は、1 件ずつ並べず、セッションごとに 1 行の再開の案内にまとまり、理由と人がすることと件数を出す（#1656）", async ({ page }) => {
  const now = new Date().toISOString();
  const item = (over: Row): Row => ({ kind: "issue", repo: "web", name: "#21", result: "repeated", reason: "検査が落ちた", title: null, position: null, waits: null, since: now, ...over });
  const run = (issue: number): Row => halted(issue, { repo: "web", result: "stopped", reason: "検査が落ちた", updated_at: now, since: now, settled: false });
  const { world } = haltedWorld([], { state: "stopped" });
  const items = [item({}), item({ name: "#22" }), item({ kind: "release", name: "patch", reason: "公開できない" })];
  Object.defineProperty(world.replies, "session_queues.list", {
    enumerable: true,
    configurable: true,
    get: () => listOf([{ machine_id: MACHINE, session_id: STARTED, queue: { status_version: "1", state: "running", concurrency: null, running: null, items, runs: [run(21), run(22)] }, received_at: now, asked: [], triager: null, escalated: [] }]),
  });
  await open(page, world, "/approvals");
  const bell = entry(page).locator("[data-count]");
  await expect(waitingRows(page)).toHaveCount(1);
  await expect(bell).toHaveText("1");
  await expect(waitingRows(page)).toContainText("失敗を捌く会話がありません");
  await expect(waitingRows(page)).not.toContainText("#21");
  await waitingRows(page).getByRole("link").click();
  await expect(detail(page).locator('[data-part="resume-todo"]')).toHaveText("セッションを再開すると、バトラーかオーガナイザーが失敗を捌きます");
  await expect(detail(page).locator('[data-part="resume-why"]')).toHaveText("このセッションには失敗を捌く会話がありません");
  await expect(detail(page).locator('[data-part="resume-count"]')).toHaveText("捌かれていない失敗: 3 件");
  await expect(detail(page).getByRole("button", { name: "再開" })).toBeVisible();
  await fits(page);
});

test("計画の asking と ndf run の waiting は、オーガナイザーが人へ出すまでどちらのパネルにも人への承認待ちとして出ず、人へ出した依頼は承認待ち・問い合わせに出て、進捗の行の「回答する」からも開ける（#1432・#2095）", async ({ page }) => {
  const at = "2026-01-02T05:00:00.000Z";
  // 依頼はオーガナイザーが捌いている間、API が答えられないとする（answerable が偽）。人へ出すと真になる
  let escalated = false;
  const world = worldOf([MERGE_ID], { second: second({ container_id: STARTED, state: { kind: "waiting", at } }) }, (row) => ({ ...row, answerable: escalated, triaged_by: escalated ? null : "organizer", place: { ...(row["place"] as Row), container_id: STARTED } }));
  world.replies["session_containers.list"] = listOf([
    { machine_id: MACHINE, session_id: STARTED, project_id: MERGE["project_id"], repository: "acme/web", branch: null, name: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, state: "running", step: null, problem: null, unsaved: null, created_at: at, updated_at: at },
  ]);
  const asking: Row = { kind: "issue", repo: "api", github: "acme/api", name: "#34", result: "asking", reason: "本番へのマージを承認するか", title: "請求の API", position: null, waits: null };
  const askedRun: Row = { repo: "api", github: "acme/api", issue: 34, title: "請求の API", result: "waiting", step: "approve_merge", reason: null, pr: 9, usd: 0.4, started_at: at, updated_at: at, steps: null };
  const waitingRun: Row = { repo: "-", issue: 8, title: "作業 8", result: "waiting", step: "approve_merge", reason: null, pr: 9, usd: 0.4, started_at: at, updated_at: at, steps: null };
  world.replies["session_queues.list"] = listOf([{ machine_id: MACHINE, session_id: STARTED, queue: { status_version: "1", state: "running", concurrency: 2, running: null, items: [asking], runs: [askedRun, waitingRun] }, received_at: at }]);
  await open(page, world, "/approvals");
  await expect(page.getByRole("heading", { level: 1, name: "承認待ち・問い合わせ" })).toBeVisible();
  // オーガナイザーが捌いている間は、承認待ち・問い合わせにも入口の件数にも出ない
  await expect(waitingRows(page)).toHaveCount(0);
  await expect(entry(page).locator("[data-count]")).toHaveCount(0);

  // 進捗のパネルにも、承認待ち・問い合わせの枠と「回答する」を出さず、だれが捌いているかだけを出す。依頼の無い実行は、続きを待っているとだけ出す
  await page.goto(`/m/${MACHINE}/c/${STARTED}/sessions/second-1?panel=queue`);
  const progress = page.getByRole("complementary", { name: "進捗" });
  await expect(progress.locator('section[data-card="ci_merge"]')).toHaveCount(1);
  expect(await progress.locator("section[data-card]").evaluateAll((all) => all.map((el) => el.getAttribute("aria-label")))).toEqual(["CI・マージ", "開発", "着手前"]);
  await expect(progress).not.toContainText("承認待ち・問い合わせ");
  for (const [key, state] of [["api/#34", "オーガナイザーが対応中"], ["-/#8", "続き待ち"]]) await expect(progress.locator(`[data-entry="${key}"] [data-line="state"]`)).toHaveText(state!);
  await expect(progress.locator('[data-part="answer"]')).toHaveCount(0);
  await showChat(page);
  await expect(page.locator(".nd-queue-band")).not.toContainText("回答待ち");

  // オーガナイザーが人へ出すと、承認待ち・問い合わせに出て、進捗の行からもその行を開いて答えられる
  escalated = true;
  await page.goto(`/m/${MACHINE}/c/${STARTED}/sessions/second-1?panel=queue`);
  await expect(progress.locator('[data-part="answer"]')).toHaveCount(1);
  await expect(progress.locator('[data-entry="api/#34"] [data-part="answer"]')).toHaveAttribute("href", `/approvals?item=${encodeURIComponent(`approval:${MERGE_ID}`)}`);
  await page.goto("/approvals");
  await expect(waitingRows(page)).toHaveCount(1);
  await expect(entry(page).locator("[data-count]")).toHaveText("1");
  await row(page, "請求の API の本番へのマージ").getByRole("link").click();
  await detail(page).getByRole("button", { name: "承認", exact: true }).click();
  await expect(page.locator('main [data-part="answered-notice"]')).toContainText("回答済み");
  expect(world.calls.filter((c) => c.name === "approvals.answer").map((c) => c.item)).toMatchObject([{ approval_id: MERGE_ID, answer: "approved" }]);
  // 答えた後は、計画と実行の記録が前のままでも「回答する」を出さない。依頼の行は初めから並べない
  await page.goto(`/m/${MACHINE}/c/${STARTED}/sessions/second-1?panel=queue`);
  await expect(progress.locator('section[data-card="ci_merge"]')).toHaveCount(1);
  await expect(progress.locator('[data-part="answer"]')).toHaveCount(0);
  await expect(progress).not.toContainText("請求の API の本番へのマージ");
});

test("セッションが停止中の実行には、続きから実行の代わりに再開を出す（#865）", async ({ page }) => {
  // 停止の前に、最後に実行中と届いた実行
  const { world } = haltedWorld([halted(12, { result: "running" })], { state: "stopped" });
  await open(page, world, "/approvals");
  await expect(row(page, "#12")).toContainText("中断");
  await row(page, "#12").getByRole("link").click();
  await expect(detail(page)).toContainText("セッションが停止しています");
  await expect(detail(page).getByRole("button", { name: "続きから実行" })).toHaveCount(0);
  await fits(page);
  await detail(page).getByRole("button", { name: "再開" }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "session_containers.resume").map((c) => c.item)).toMatchObject([{ machine_id: MACHINE, session_id: STARTED }]);
});

test("再開で続きを始められなかった実行は、中断のまま理由を出し、続きから実行できる（#932）", async ({ page }) => {
  const { world } = haltedWorld([halted(12, { result: "stopped_by_user", interrupted: true, continue_problem: "tmux: command not found" })]);
  await open(page, world, "/approvals");
  await expect(row(page, "#12")).toContainText("中断");
  await row(page, "#12").getByRole("link").click();
  await expect(detail(page)).toContainText("続きを始められませんでした");
  await expect(detail(page)).toContainText("tmux: command not found");
  await expect(detail(page).getByRole("button", { name: "続きから実行" })).toBeVisible();
  await fits(page);
});

test("順番待ちだった実行を再開で始められず、NDF の一覧にも無いとき、番号と理由が進捗と承認待ち・問い合わせに出て、続きから実行して始まると消える（#2471）", async ({ page }) => {
  // 10 秒ごとの受信を待つ
  test.setTimeout(60_000);
  const mark = { name: "#12", updated_at: STOPPED_AT, repo: "/work/web", problem: "tmux: command not found" };
  const runs = await readQueueRuns({ marks: [mark], listed: [] });
  const { world, container } = haltedWorld(runs);
  await open(page, world, `/m/${MACHINE}/c/${STARTED}/sessions/second-1?panel=queue`);
  const line = page.locator('[data-entry="-/#12"]');
  await expect(line).toHaveAttribute("data-group", "paused");
  await expect(line).toContainText("対処する");
  // 理由は、行の題を押して開く実行の詳細に出る
  await page.locator('section[data-card="paused"] > details > summary').click();
  await line.locator("a.nd-run-line").click();
  await expect(page.locator('[data-part="run-detail"]')).toContainText("tmux: command not found");
  await page.goto("/approvals");
  await expect(row(page, "#12")).toContainText("中断");
  await row(page, "#12").getByRole("link").click();
  await expect(detail(page)).toContainText("続きを始められませんでした");
  await expect(detail(page)).toContainText("tmux: command not found");
  await fits(page);
  await detail(page).getByRole("button", { name: "続きから実行" }).click();
  await expect(detail(page)).toContainText("PC で続きを始めています");
  expect(world.calls.filter((c) => c.name === "session_runs.continue").map((c) => c.item)).toMatchObject([{ machine_id: MACHINE, session_id: STARTED, issue: 12, updated_at: STOPPED_AT }]);
  // 始まると、NDF の一覧に出る
  Object.assign(container["continued_run"] as Row, { state: "started" });
  runs.splice(0, Infinity, ...(await readQueueRuns({ marks: [mark], listed: [{ kind: "issue", name: "#12", result: "running", step: "build", updated_at: new Date().toISOString() }] })));
  await expect(waitingRows(page)).toHaveCount(0, { timeout: 15_000 });
  await page.goto(`/m/${MACHINE}/c/${STARTED}/sessions/second-1?panel=queue`);
  await expect(line).toHaveAttribute("data-group", "running");
});

test("質問の待ち時間はハートビートが届いても質問が出た時刻から数え、時刻の無い許可には時間を出さない。API に無い操作を呼ばず、読めませんでしたと出ない（#829）", async ({ page }) => {
  const HOUR = 3_600_000;
  const asking = `${QUESTION.slice(0, QUESTION.lastIndexOf("-"))}-${Date.now() - HOUR - 20 * 60_000}`;
  const beat = () => new Date().toISOString();
  const world = worldOf([], { first: first({ state: { kind: "waiting", at: beat(), terminal_waiting: true } }), second: second({ open_questions: [asking], state: { kind: "asking", at: beat() } }) });
  const called: string[] = [];
  page.on("request", (request) => called.push(new URL(request.url()).pathname));
  await open(page, world, "/approvals");
  const question = row(page, "請求書の一覧の並び順は");
  await expect(question).toContainText("待機 1 時間");
  const started = await question.locator("time").getAttribute("datetime");
  world.others = [second({ open_questions: [asking], name: "次のハートビート", state: { kind: "asking", at: beat() } })];
  await expect(question).toContainText("次のハートビート", { timeout: 15_000 });
  await expect(question).toContainText("待機 1 時間");
  await expect(question.locator("time")).toHaveAttribute("datetime", started!);
  await expect(waitingRows(page).last()).toContainText("ターミナルでの選択");
  await expect(row(page, "ターミナルでの選択").locator("time")).toHaveCount(0);
  await expect(waitingList(page)).not.toContainText("読めませんでした");
  await expect(waitingList(page)).not.toContainText("オーガナイザー");
  expect(called).toContain("/v1/approvals/list");
  expect(called.filter((path) => path.startsWith("/v1/organizers/"))).toEqual([]);
});

test("所有PC が 2 台あるとき、端末での選択の行と詳細に、そのセッションの PC の名前が切れずに出て、コマンドも最後まで見える（#2504）", async ({ page }) => {
  const [HOME, OFFICE] = ["mch_01935b4e-7c2a-7d10-8f3e-00000000e2f1", "会社の MacBook Pro 16 インチ"];
  const at = new Date().toISOString();
  const world = worldOf([], { first: first({ state: { kind: "waiting", at } }), second: second({ container_id: STARTED, name: "請求書の一覧の並び順を直す長い名前のセッション", state: { kind: "waiting", at, terminal_waiting: true, terminal_waiting_since: at, terminal_waiting_kind: "account" } }) });
  world.chunks = [];
  world.replies["machines.list"] = listOf([
    { ...world.machine, name: OFFICE },
    { ...world.machine, machine_id: HOME, name: "家の Linux" },
  ]);
  await open(page, world, "/approvals");
  const line = row(page, "ターミナルでの選択");
  const name = line.locator('[data-part="machine"]');
  await expect(name).toHaveText(OFFICE);
  // 枠の外へはみ出さず、途中で折れもしない
  const whole = (target: typeof name) =>
    target.evaluate((element) => {
      const [own, list] = [element.getBoundingClientRect(), element.closest("li, main")!.getBoundingClientRect()];
      const range = document.createRange();
      range.selectNodeContents(element);
      return { inside: own.left >= list.left && own.right <= list.right, lines: range.getClientRects().length, clipped: element.scrollWidth > element.clientWidth && getComputedStyle(element).overflowX !== "visible" };
    });
  expect(await whole(name)).toEqual({ inside: true, lines: 1, clipped: false });
  await fits(page);

  await line.getByRole("link").click();
  const run = detail(page).locator('[data-part="run-on-machine"]');
  await expect(run).toContainText(`${OFFICE}（macOS）`);
  await expect(run.locator("strong")).toBeInViewport({ ratio: 1 });
  await expect(detail(page)).not.toContainText("家の Linux");
  await expect(detail(page)).toContainText("アカウントの確認");
  const command = detail(page).locator("pre");
  await expect(command).toContainText("attach -t session");
  expect(await command.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await fits(page);
});

test("裏のコマンドがブラウザーでの承認を待つ間、会話は要対応になり、一覧に URL・コード・期限が出る。承認されると消える", async ({ page }) => {
  const expires = new Date(Date.now() + 600_000).toISOString();
  const approval = { command: "gh auth refresh", url: "https://github.com/login/device", code: "ABCD-1234", expires_at: expires };
  const state = { kind: "waiting", at: new Date().toISOString() };
  const world = worldOf([], { first: first({ state }), second: second({ state: { ...state, browser_approval: approval } }) });
  // この会話には、答えていない質問が無い
  world.chunks = [];
  pushLines(world, [humanLine(1)]);
  await open(page, world, SECOND);
  await expect(entry(page).locator("[data-count]")).toHaveText("1");
  await expect(page.locator('.nd-local-top [data-state="attention"], .nd-local-top').first()).toContainText("要対応");
  // 上の帯の「回答待ち」を 1 回押すと、答える所が開く
  await page.getByRole("link", { name: "回答待ち 1" }).click();
  await expect(detail(page).getByRole("link", { name: approval.url })).toBeVisible();
  await expect(detail(page)).toContainText("ABCD-1234");
  await expect(detail(page).locator("time")).toHaveAttribute("datetime", expires);

  // 承認されると、PC から届く状態の印が消える
  world.others = [second({ state })];
  await expect(detail(page)).toContainText("待っていません", { timeout: 15_000 });
  await expect(entry(page).locator("[data-count]")).toHaveCount(0);
  await expect(waitingRows(page)).toHaveCount(0);
});

test("ブラウザーでの承認は、承認されないまま期限が切れても消える", async ({ page }) => {
  // 15 秒後の期限切れと、その後の受信を待つ
  test.setTimeout(60_000);
  const state = { kind: "waiting", at: new Date().toISOString(), browser_approval: { command: "gh auth login", url: "https://github.com/login/device", code: "WXYZ-9876", expires_at: new Date(Date.now() + 15_000).toISOString() } };
  await open(page, worldOf([], { first: first({ state: { kind: "waiting", at: state.at } }), second: second({ state }) }), "/approvals");
  await expect(row(page, "gh auth login")).toBeVisible();
  await expect(row(page, "gh auth login")).toHaveCount(0, { timeout: 30_000 });
  await expect(entry(page).locator("[data-count]")).toHaveCount(0);
});

test("どのページからも 1 回で一覧を開け、件数が見える", async ({ page }) => {
  await open(page, worldOf([MERGE_ID, ASK_ID]), FIRST);
  // サインインの戻りが終わってから、ほかのページを直に開く
  await expect(entry(page).locator("[data-count]")).toHaveText("2");
  for (const path of [FIRST, "/", "/me", "/me/machines", `/p/${String(MERGE["project_id"])}/approvals/${MERGE_ID}`]) {
    await page.goto(path);
    await expect(entry(page), path).toHaveCount(1);
    await expect(entry(page).locator("[data-count]"), path).toHaveText("2");
    await expect(entry(page), path).toBeInViewport();
    // 640 px 以上ではサイドバーに、640 px 未満では 1 つのページに出す
    const paned = page.viewportSize()!.width >= 640;
    await entry(page).click();
    if (!paned) await expect(page, path).toHaveURL("/approvals");
    await expect(waitingRows(page), path).toHaveCount(2);
  }
});

test("一覧で答えると、会話を開かずに答えが渡り、640 px 以上では結果が詳細に残り、640 px 未満では次の行へ進む。会話と入口の件数からも消える", async ({ page }) => {
  const world = worldOf([MERGE_ID, ASK_ID]);
  await open(page, world, "/approvals");
  await row(page, "請求の API の本番へのマージ").getByRole("link").click();
  await expect(detail(page).locator("[data-material]")).toContainText("請求の一覧を、月で絞り込める");
  expect(await smallTargets(page)).toEqual([]);
  await detail(page).getByRole("button", { name: "承認", exact: true }).click();
  await expect(page.locator('main [data-part="answered-notice"]')).toContainText("回答済み");
  if (page.viewportSize()!.width >= 640) {
    // 答えた行は一覧から消え、残りの行だけになる
    await expect(waitingRows(page)).toHaveCount(1);
    await expect(row(page, "請求の API の本番へのマージ")).toHaveCount(0);
    // 詳細は次の行に替わらず、答え・答えた人を出したまま残る
    await expect(page).toHaveURL(new RegExp(`item=approval%3A${MERGE_ID}`));
    await expect(detail(page).locator('[data-part="detail-head"]')).toContainText("請求の API の本番へのマージ");
    await expect(detail(page).locator("[data-answered]")).toContainText("acme");
    await expect(detail(page).getByRole("radio", { name: /足さない/ })).toHaveCount(0);
    await expect(detail(page).getByRole("button", { name: "承認", exact: true })).toHaveCount(0);
    // フォーカスは一覧へ移らず、詳細に留まる
    await expect(detail(page)).toBeFocused();
  } else {
    // 次の行（`ndf ask` の質問）の材料と選択肢が開く
    await expect(page).toHaveURL(new RegExp(`item=approval%3A${ASK_ID}`));
    await expect(detail(page).getByRole("radio", { name: /足さない/ })).toBeVisible();
  }
  expect(world.calls.filter((c) => c.name === "approvals.answer").map((c) => c.item)).toMatchObject([{ approval_id: MERGE_ID, answer: "approved" }]);
  await expect(entry(page).locator("[data-count]")).toHaveText("1");

  // 会話には承認・質問の行を出さず、帯の回答待ちが残りの 1 件を数える（#1714）
  await page.goto(FIRST);
  await expect(page.locator(".nd-queue-band")).toHaveText("回答待ち 1");
  await expect(page.locator(".nd-queue-band [data-group='answer']")).toHaveAttribute("href", `/approvals?item=approval%3A${ASK_ID}`);
  await expect(page.locator("[data-approval]")).toHaveCount(0);
});

test("標準の質問にも一覧の中で答えられ、答えは質問の会話へ渡る", async ({ page }) => {
  const at = new Date().toISOString();
  const world = worldOf([], { first: first({ state: { kind: "waiting", at } }), second: second({ open_questions: [QUESTION], state: { kind: "asking", at } }) });
  await open(page, world, "/approvals");
  await row(page, "請求書の一覧の並び順は").getByRole("link").click();
  await detail(page).getByRole("radio", { name: /古い順/ }).check();
  // 送った答えは、PC の会話へ渡ったものとして返る
  Object.defineProperty(world.replies, "local_inputs.list", {
    enumerable: true,
    get: () => listOf(world.calls.filter((c) => c.name === "local_inputs.create").map((c) => ({ input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e763", question_id: c.item["question_id"], answers: c.item["answers"], state: "delivered", created_at: at }))),
  });
  await detail(page).getByRole("button", { name: "回答を送信" }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item)).toEqual([
    expect.objectContaining({ machine_id: MACHINE, container_id: "dev-2", session_id: "second-1", question_id: QUESTION, answers: ["古い順"] }),
  ]);
  await expect(page.locator('main [data-part="answered-notice"]')).toContainText("回答を送信しました");
  world.others = [second({ state: { kind: "working", at } })];
  await expect(waitingRows(page)).toHaveCount(0, { timeout: 15_000 });
  await expect(entry(page).locator("[data-count]")).toHaveCount(0);
  // 640 px 以上では、質問が閉じても、質問と送った答えを詳細に残し、もう一度は答えさせない
  if (page.viewportSize()!.width >= 640) {
    await expect(detail(page)).toContainText("請求書の一覧の並び順は");
    await expect(detail(page).locator('[data-part="answer"]')).toContainText("古い順");
    await expect(detail(page).getByRole("button", { name: "回答を送信" })).toHaveCount(0);
  }
});

test("`ndf ask` の質問に答えていない間も、会話に送った文が渡り、返事が出る", async ({ page }) => {
  const world = worldOf([ASK_ID]);
  await open(page, world, FIRST);
  const band = page.locator(".nd-queue-band");
  await expect(band).toHaveText("回答待ち 1");
  await page.locator(".nd-composer textarea").fill("先に README を直してください");
  await page.getByRole("button", { name: "送る", exact: true }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item)).toEqual([
    expect.objectContaining({ session_id: "organizer-1", question_id: null, answers: ["先に README を直してください"] }),
  ]);
  pushLines(world, [
    JSON.stringify({ type: "assistant", uuid: "a-2", timestamp: new Date().toISOString(), message: { id: "msg-2", role: "assistant", model: "example-model", content: [{ type: "text", text: "README を直しました。" }] } }),
  ]);
  await expect(page.locator(".nd-chat-flow")).toContainText("README を直しました。", { timeout: 10_000 });
  // 質問は答えるまで残る
  await expect(band).toHaveText("回答待ち 1");
});

test("PC で許していない開発コンテナの質問は、件数にも一覧にも入れない。会話では質問と答える場所を出し、許すと一覧に入る（#794・#952）", async ({ page }) => {
  const world = worldOf([], { first: first({ state: { kind: "waiting", at: new Date().toISOString() } }), second: second({ open_questions: [QUESTION], state: { kind: "asking", at: new Date().toISOString() } }) });
  world.machine["dev_container_input"] = false;
  await open(page, world, SECOND);
  await expect(page.locator(".nd-chat-flow")).toContainText("請求書の一覧の並び順は");
  await expect(page.locator('[data-part="answer-place"]')).toHaveText("回答は PC のターミナルで行います");
  await expect(page.locator('[data-part="dev-container-input"]:visible')).toContainText("dev-containers input on");
  await expect(page.getByRole("button", { name: "回答を送信" })).toHaveCount(0);
  await expect(page.locator(".nd-composer")).toHaveCount(0);
  await expect(page.locator(".nd-local-top")).not.toContainText("要対応");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.goto("/approvals");
  await expect(waitingList(page).locator('[data-state="empty"]')).toBeVisible();
  await expect(entry(page).locator("[data-count]")).toHaveCount(0);
  world.machine["dev_container_input"] = true;
  await expect(row(page, "請求書の一覧の並び順は")).toHaveCount(1, { timeout: 15_000 });
});

for (const storage of ["secure_enclave", "file"]) {
  test(`PC で許していない開発コンテナの会話で順にフォーカスを送っても、PC で打つコマンドの案内（キーの保存先 ${storage}）が要素を隠さない（#794）`, async ({ page }) => {
    const world = worldOf([MERGE_ID, ASK_ID]);
    // OS が分からない保存先（file）では、コマンドを 2 つ出す
    Object.assign(world.machine, { dev_container_input: false, key_storage: storage });
    // 送る量が多くなるよう、低い画面で確かめる
    await page.setViewportSize({ width: page.viewportSize()!.width, height: 600 });
    await open(page, world, FIRST);
    await expect(page.locator('main [data-part="dev-container-input"]')).toBeVisible();
    await expect(page.locator(".nd-chat-flow a, .nd-chat-flow button").first()).toBeVisible();
    // 会話の全体を囲む一覧は、画面より高いので除く
    expect((await hiddenFocus(page)).filter((name) => !name.startsWith("OL "))).toEqual([]);
  });
}
