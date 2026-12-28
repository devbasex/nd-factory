import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { closePanel, panelToggle } from "./support/panel.ts";

// 会話の入力欄のまわりの情報と、本文を読める高さ（#883）。裏で ndf run を 3 件流している会話で測る。
// どの行を出すかの決め方と文言は、単体テスト（local-session・context-limit・session-status）が見る

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

const run = (issue: number) => ({
  repo: "acme", issue, title: null, result: "running", step: "check", reason: null, pr: null, usd: 0.5, started_at: ago(5045), updated_at: ago(300),
  steps: [{ id: "check", label: "検査", state: "running", seconds: null, retries: 0, output: null }],
});
const queue = { status_version: "1", state: null, concurrency: null, running: null, items: [], runs: [run(86), run(539), run(529)] };
const container = {
  machine_id: MACHINE, session_id: SES, project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000b001", repository: "acme/web", branch: "main", name: null, state: "running", step: null, problem: null,
  unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: ago(9000), updated_at: ago(9000),
};
const status = () => ({
  schema: 1,
  updated_at: ago(5),
  model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
  effort: "high",
  context: { used_tokens: 252000, used_percentage: 63, window_size: 400000 },
  rate_limits: { five_hour_used_percentage: 30, seven_day_used_percentage: 36 },
  claude_code_version: "2.1.0",
  account_label: "acme-dev",
});

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const APPROVALS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const DETAILS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map(({ item }) => item);
const waitingOf = (gate: string): Row => {
  const detail = DETAILS.find((item) => item["gate"] === gate)!;
  const row = APPROVALS.find((item) => item["approval_id"] === detail["approval_id"])!;
  return { ...row, state: "waiting", place: { ...(row["place"] as Row), machine_id: MACHINE, container_id: SES } };
};

// gates は待っている依頼の種類、idle は裏の作業が無いこと
async function open(page: Page, state: object = {}, inputs: readonly object[] = [], context: object = {}, { gates = [], idle = false }: { gates?: readonly string[]; idle?: boolean } = {}) {
  const world = newWorld({
    session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", last_chunk_at: ago(540), status: { ...status(), context: { ...status().context, ...context } }, state: { kind: "waiting", at: ago(0), ...state } }),
    replies: {
      "session_containers.list": listOf([container]),
      "session_queues.list": listOf([{ machine_id: MACHINE, session_id: SES, received_at: ago(540), queue: idle ? { ...queue, runs: [] } : queue }]),
      "projects.list": (sampleOf("projects.list") as { normal: unknown[] }).normal[0],
      "approvals.list": listOf(gates.map(waitingOf)),
      "approvals.get": { ok: true, item: DETAILS.find((item) => item["gate"] === "merge") },
      "local_inputs.list": listOf(inputs),
      "local_inputs.create": { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } },
    },
  });
  pushLines(world, Array.from({ length: 40 }, (_, i) => humanLine(i)));
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 39");
  if (!idle) await expect(page.locator(".nd-queue-band")).toContainText("実行中 3");
  return world;
}

const field = (page: Page) => page.locator(".nd-composer textarea");
// 入力欄などの固定の領域の上端から、画面の下端まで
const fixedHeight = (page: Page) => page.evaluate(() => innerHeight - document.querySelector(".nd-chat-dock")!.getBoundingClientRect().top);
const endShown = (page: Page) =>
  page.evaluate(() => document.querySelector(".nd-chat-flow")!.lastElementChild!.getBoundingClientRect().bottom <= document.querySelector(".nd-chat-dock")!.getBoundingClientRect().top + 1);
// 入力欄の上の 1 行に出ているもの。2 つ以上なら、決まりに反する
const lines = (page: Page) =>
  page.locator(".nd-activity, .nd-dock-line, .nd-dock-text").evaluateAll((all) => all.filter((e) => e.checkVisibility()).map((e) => (e as HTMLElement).dataset["part"] ?? (e as HTMLElement).dataset["activity"]));
const input = (state: string, over: object = {}) => ({ input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e304", question_id: null, answers: ["届いていない、長い文です。".repeat(8)], state, created_at: ago(60), ...over });
const working = { kind: "working", at: ago(0), since: ago(80) };
const full = { used_tokens: 462000, used_percentage: 46, window_size: 1000000, decide_from: 400000, limit: 450000 };

// 欄の上に出る行の形ごとに 1 つ。質問待ち・承認待ち・考えているだけの状態は、下の形に含まれるので足さない
type Case = { name: string; state?: object; gates?: readonly string[]; inputs?: readonly object[]; context?: object; idle?: boolean; answers: number; line: string | undefined };
const CASES: readonly Case[] = [
  { name: "いつも", idle: true, answers: 0, line: undefined },
  // 件数と時間は、長くても省かれない（#993）
  { name: "質問と承認の両方を待ち、裏で長く作業中", state: { background: { count: 10, since: ago(12 * 3600 + 24 * 60) } }, gates: ["merge", "ask"], idle: true, answers: 2, line: "background" },
  // 送信待ちの文は会話の末尾の行に出すので、欄の上は動いていることのまま（#1044）
  { name: "処理中の送信待ち", state: working, inputs: [input("pending")], answers: 0, line: "thinking" },
  { name: "送信の失敗", inputs: [input("failed", { failure: "not_delivered" }), input("failed", { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e305" })], gates: ["merge"], answers: 1, line: "sent" },
  { name: "コンテキストの上限", context: full, answers: 0, line: "context-limit" },
];

test.describe("スマートフォンの幅", () => {
  test.skip(({ viewport }) => viewport!.width >= 640, "狭い幅だけの形");

  for (const { name, state, gates, inputs, context, idle, answers, line } of CASES) {
    test(`${name}: 入力欄の上は 1 行までで、下に固定される分が 170 px 以下、触れている間は 100 px 以下になる（#951）`, async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 640 });
      await open(page, state, inputs, context, { gates: gates ?? [], idle: idle ?? false });
      await expect(page.locator('.nd-queue-band [data-group="answer"]')).toHaveText(answers === 0 ? [] : [`回答待ち ${answers}`]);
      await expect.poll(() => lines(page)).toEqual(line === undefined ? [] : [line]);
      expect(await page.locator('.nd-activity [data-part="activity-doing"]').evaluateAll((all) => all.every((e) => e.scrollWidth <= e.clientWidth))).toBe(true);
      expect(await smallTargets(page)).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect.poll(() => endShown(page)).toBe(true);
      await expect.poll(() => fixedHeight(page)).toBeLessThanOrEqual(170);
      await field(page).focus();
      await expect.poll(() => fixedHeight(page)).toBeLessThanOrEqual(100);
      // 書き始めても 1 行のまま
      await field(page).fill("続けて");
      expect((await lines(page)).length).toBeLessThanOrEqual(1);
      await expect.poll(() => fixedHeight(page)).toBeLessThanOrEqual(100);
    });
  }

  test("入力欄に触れている間は、欄とボタンだけを残して 80 px 以下になり、離れると戻る。長い文を書いても、見えている高さの 3 分の 1 を超えず、中で送る", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 500 });
    await open(page);
    const hidden = [page.locator('[data-nav="list"]'), page.locator(".nd-status"), page.locator(".nd-activity"), page.locator(".nd-queue-band")];
    for (const part of hidden) await expect(part).toBeVisible();
    await field(page).focus();
    for (const part of hidden) await expect(part).toBeHidden();
    await expect.poll(() => fixedHeight(page)).toBeLessThanOrEqual(80);
    await expect.poll(() => endShown(page)).toBe(true);
    await field(page).fill("長い文の 1 行\n".repeat(60));
    await expect.poll(async () => (await page.locator(".nd-composer-box").boundingBox())!.height).toBeLessThanOrEqual(500 / 3);
    expect(await field(page).evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await expect.poll(() => endShown(page)).toBe(true);
    await field(page).blur();
    for (const part of hidden) await expect(part).toBeVisible();
  });

  test("入力欄に触れたまま、送るボタンと渡せなかった文のボタンを 1 回で押せる。渡せなかった文は隠れない", async ({ page }) => {
    const failed = { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e304", question_id: null, answers: ["届かない文"], state: "failed", failure: "not_delivered", created_at: ago(60) };
    const world = await open(page, {}, [failed]);
    const called = (name: string) => world.calls.filter((c) => c.name === name).length;
    world.replies["local_inputs.withdraw"] = { ok: true, item: { input_id: failed.input_id } };
    await field(page).fill("続けて");
    await expect(page.locator(".nd-sent-messages")).toContainText("届かない文");
    // click は押す前に位置を測るだけなので、欄から離れて行が戻ると、離した所にボタンが無くなる
    await page.getByRole("button", { name: "送る", exact: true }).click();
    await expect.poll(() => called("local_inputs.create")).toBe(1);
    await expect(field(page)).toBeFocused();
    await page.getByRole("button", { name: "消す", exact: true }).click();
    await expect.poll(() => called("local_inputs.withdraw")).toBe(1);
  });
});

test.describe("1280 px と 390 px を行き来する", () => {
  test.skip(({ viewport }) => viewport!.width !== 1280, "幅はテストの中で変えるので、1 つの枠だけで見る");
  const PHONE = { width: 390, height: 844 };
  const panel = (page: Page) => page.locator('.nd-panel[data-panel="queue"]');

  test("390 px では、見出しのボタン・進捗の帯・会話の中のリンクのどれから進捗を開いても、閉じるとフォーカスが開いた所へ戻る（#2656）", async ({ page }) => {
    await page.setViewportSize(PHONE);
    await open(page);
    for (const opener of [panelToggle(page), page.locator(".nd-queue-band a"), page.locator('.nd-activity[data-activity="background"] a')]) {
      await opener.press("Enter");
      await expect(panel(page)).toBeFocused();
      // 会話は見えなくなり、開いた所はフォーカスを保てない
      await expect(opener).toBeHidden();
      await closePanel(page);
      await expect(panel(page)).toHaveCount(0);
      await expect(opener).toBeFocused();
    }
  });

  test("390 px で進捗を閉じても覚えず、1280 px で開くと初めから開く。1280 px で閉じると覚え、読み込み直しても閉じたままにする（#2656）", async ({ page }) => {
    await page.setViewportSize(PHONE);
    await open(page);
    await expect(panel(page)).toHaveCount(0);
    await panelToggle(page).click();
    await expect(panel(page)).toBeVisible();
    await closePanel(page);
    await expect(panel(page)).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    await expect(panel(page)).toBeVisible();
    await closePanel(page);
    await expect(panel(page)).toHaveCount(0);
    await page.reload();
    await expect(page.locator(".nd-queue-band")).toContainText("実行中 3");
    await expect(panel(page)).toHaveCount(0);
  });
});

test("進捗の帯は、会話の末尾でも途中でも見出しのすぐ下に留まり、帯のどこを押しても進捗のパネルが開く（#1069）", async ({ page }) => {
  test.skip(page.viewportSize()!.width < 1024, "見出しも留める幅だけ。640 px 以上の留め方は同じ");
  await open(page);
  // 横に並ぶ幅では、実行があると進捗のパネルが初めから開いている
  await expect(page.locator(".nd-panel")).toBeVisible();
  await closePanel(page);
  await expect(page.locator(".nd-panel")).toHaveCount(0);
  const edges = () =>
    page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      // パネルの配置（640 px 以上）では、会話のパネルのタブの列のすぐ下に留める
      const above = document.querySelector(".nd-panels .dv-groupview:has(.nd-local-top) > .dv-tabs-and-actions-container")!.getBoundingClientRect().bottom;
      return [box(".nd-local-top").top - above, box(".nd-queue-band").top - box(".nd-local-head").bottom, box(".nd-queue-band").bottom - box(".nd-local-top").bottom].map(Math.round);
    });
  const scrolled = () => page.evaluate(() => document.querySelector(".nd-panels .nd-body")!.scrollTop);
  await expect.poll(scrolled).toBeGreaterThan(500);
  expect(await edges()).toEqual([0, 0, 0]);
  const toMiddle = () => page.evaluate(() => document.querySelector(".nd-panels .nd-body")!.scrollTo(0, 300));
  // 開いた直後は新しい発言だけがあり、上へ送ると古い発言を読み足して、読んでいた行が動かないように位置を直す。読み終えてから、途中へ送り直す
  await toMiddle();
  await expect(page.locator("main .nd-chat-flow").getByText("発言 0", { exact: true })).toBeAttached();
  await expect.poll(scrolled).toBeGreaterThan(500);
  await toMiddle();
  // 行の高さが決まるとブラウザーが位置を少し直すので、途中にいることだけを見る
  await expect.poll(async () => (await scrolled()) > 200 && (await scrolled()) < 500).toBe(true);
  expect(await edges()).toEqual([0, 0, 0]);
  const band = page.locator(".nd-queue-band");
  expect(await page.locator(".nd-queue-open").boundingBox()).toEqual(await band.boundingBox());
  await band.click();
  await expect(page.getByRole("complementary", { name: "進捗" })).toBeVisible();
});
