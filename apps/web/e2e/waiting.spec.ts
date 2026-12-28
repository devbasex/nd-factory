import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { hiddenFocus, overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { handedToHuman } from "./support/handed.ts";
import { waitingRows } from "./support/panel.ts";

// 「承認待ち・問い合わせ」（#763）。2 つのセッションの、人の答えを待つものが 1 つの一覧に並び、会話を開かずに答えられる。
// 出すものの決まり・止まった行の操作・種類での絞り込みは単体テスト（test/bell.test.tsx・test/waiting-run.test.tsx・test/screens.test.tsx）が確かめる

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

// waiting は、答えるまで待っている依頼の ID。答えると外れる
function worldOf(waiting: readonly string[], sessions: { first?: Row; second?: Row } = {}): LocalWorld {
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
  Object.defineProperty(world.replies, "approvals.list", { enumerable: true, get: () => listOf(ROWS.filter((row) => open().includes(String(row["approval_id"])))) });
  Object.defineProperty(world.replies, "approvals.get", {
    enumerable: true,
    get: () => {
      const detail = latest() === ASK_ID ? ASK : MERGE;
      const done = { state: "answered", delivery: "pending", answer: { word: "approved", reason: null, option: null, step: null, answered_by_name: "acme", developer_mode: null, answered_at: "2026-01-02T03:10:00.000Z" } };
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

test("2 つのセッションの承認・質問・許可・失敗が、1 つの一覧に待ち始めた古い順に並び、会話を止めるものが分かる。失敗した実行は、詳細から続きから実行できる", async ({ page }) => {
  const at = "2026-01-02T05:00:00.000Z";
  const world = worldOf([MERGE_ID, ASK_ID], { second: second({ container_id: STARTED, open_questions: [QUESTION], state: { kind: "asking", at, terminal_waiting: true, terminal_waiting_since: at } }) });
  const container: Row = { machine_id: MACHINE, session_id: STARTED, project_id: MERGE["project_id"], repository: "acme/web", branch: null, name: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, state: "running", step: null, problem: null, unsaved: null, created_at: at, updated_at: at };
  world.replies["session_containers.list"] = listOf([container]);
  // 所有PC が 2 台あるときは、行に PC の名前も出る（#2504）
  world.replies["machines.list"] = listOf([
    { ...world.machine, name: "会社の MacBook Pro 16 インチ" },
    { ...world.machine, machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e2f1", name: "家の Linux" },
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
  // PC の名前は、枠の外へはみ出さず、途中で折れもしない
  const machine = await row(page, "ターミナルでの選択").locator('[data-part="machine"]').evaluate((element) => {
    const [own, list] = [element.getBoundingClientRect(), element.closest("li")!.getBoundingClientRect()];
    const range = document.createRange();
    range.selectNodeContents(element);
    return { inside: own.left >= list.left && own.right <= list.right, lines: range.getClientRects().length };
  });
  expect(machine).toEqual({ inside: true, lines: 1 });
  const since = await waitingRows(page).evaluateAll((all) => all.map((e) => Date.parse(e.querySelector("time")?.getAttribute("datetime") ?? "")));
  expect(since).toEqual([...since].sort((a, b) => a - b));
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  const tags = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
  expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations.map((v) => v.id)).toEqual([]);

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

  // 失敗した実行を、詳細から続きから実行できる（#865）
  world.replies["session_runs.continue"] = { ok: true, item: container };
  await detail(page).getByRole("button", { name: "続きから実行" }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "session_runs.continue").map((c) => c.item)).toMatchObject([{ machine_id: MACHINE, session_id: STARTED, issue: 12, updated_at: failed.updated_at }]);
});

test("一覧で答えると、会話を開かずに答えが渡り、結果が詳細に残る。会話と入口の件数からも消える", async ({ page }) => {
  const world = worldOf([MERGE_ID, ASK_ID]);
  await open(page, world, "/approvals");
  await row(page, "請求の API の本番へのマージ").getByRole("link").click();
  await expect(detail(page).locator("[data-material]")).toContainText("請求の一覧を、月で絞り込める");
  expect(await smallTargets(page)).toEqual([]);
  await detail(page).getByRole("button", { name: "承認", exact: true }).click();
  await expect(page.locator('main [data-part="answered-notice"]')).toContainText("回答済み");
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
  // 質問が閉じても、質問と送った答えを詳細に残し、もう一度は答えさせない
  await expect(detail(page)).toContainText("請求書の一覧の並び順は");
  await expect(detail(page).locator('[data-part="answer"]')).toContainText("古い順");
  await expect(detail(page).getByRole("button", { name: "回答を送信" })).toHaveCount(0);
});

test("PC で許していない開発コンテナの会話で順にフォーカスを送っても、PC で打つコマンドの案内が要素を隠さない（#794）", async ({ page }) => {
  const world = worldOf([MERGE_ID, ASK_ID]);
  // 案内が最も高くなる、コマンドを 2 つ出す形（OS が分からない保存先）で確かめる
  Object.assign(world.machine, { dev_container_input: false, key_storage: "file" });
  // 送る量が多くなるよう、低い画面で確かめる
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 600 });
  await open(page, world, FIRST);
  await expect(page.locator('main [data-part="dev-container-input"]')).toBeVisible();
  await expect(page.locator(".nd-chat-flow a, .nd-chat-flow button").first()).toBeVisible();
  // 会話の全体を囲む一覧は、画面より高いので除く
  expect((await hiddenFocus(page)).filter((name) => !name.startsWith("OL "))).toEqual([]);
});
