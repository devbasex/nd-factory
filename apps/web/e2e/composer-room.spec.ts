import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 会話の入力欄のまわりの情報と、本文を読める高さ（#883）。裏で ndf run を 3 件流している会話で測る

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
  unsaved: null, repository_facts: null, continued_run: null, dismissed_runs: [], consultation: null, created_at: ago(9000), updated_at: ago(9000),
};
const status = () => ({
  schema: 1,
  updated_at: ago(5),
  model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
  effort: "high",
  context: { used_tokens: 252000, used_percentage: 63, window_size: 400000 },
  cost_usd: 1.25,
  rate_limits: { five_hour_used_percentage: 30, seven_day_used_percentage: 36 },
  claude_code_version: "2.1.0",
  account_label: "acme-dev",
});

async function open(page: Page, state: object = {}, inputs: readonly object[] = [], context: object = {}) {
  const world = newWorld({
    session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", last_chunk_at: ago(540), status: { ...status(), context: { ...status().context, ...context } }, state: { kind: "waiting", at: ago(0), ...state } }),
    replies: {
      "session_containers.list": listOf([container]),
      "session_queues.list": listOf([{ machine_id: MACHINE, session_id: SES, received_at: ago(540), queue }]),
      "local_inputs.list": listOf(inputs),
      "local_inputs.create": { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } },
    },
  });
  pushLines(world, Array.from({ length: 40 }, (_, i) => humanLine(i)));
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 39");
  await expect(page.locator(".nd-activity")).toContainText("（3 件・1 時間 24 分）");
  return world;
}

const field = (page: Page) => page.locator(".nd-composer textarea");
// 入力欄などの固定の領域の上端から、画面の下端まで
const fixedHeight = (page: Page) => page.evaluate(() => innerHeight - document.querySelector(".nd-chat-dock")!.getBoundingClientRect().top);
const endShown = (page: Page) =>
  page.evaluate(() => document.querySelector(".nd-chat-flow")!.lastElementChild!.getBoundingClientRect().bottom <= document.querySelector(".nd-chat-dock")!.getBoundingClientRect().top + 1);
// 固定の領域に見えている行
const rows = (page: Page) =>
  page.locator(".nd-chat-dock > :not(.nd-composer), .nd-composer > *").evaluateAll((all) =>
    all.filter((e) => e.checkVisibility() && !e.matches(".nd-visually-hidden") && e.getBoundingClientRect().height > 0 && (e.textContent ?? "").trim() !== "").map((e) => e.className),
  );

test("いつもの入力欄のまわりは、裏の作業の 1 行・入力欄・モデルとコンテキストの 1 行だけになる", async ({ page }) => {
  await open(page);
  expect(await rows(page)).toEqual(["nd-activity", "nd-composer-box", "nd-status"]);
  const line = page.locator(".nd-activity");
  await expect(line).toHaveText(/裏で作業しています（3 件・1 時間 24 分）$/);
  expect((await line.boundingBox())!.height).toBeLessThanOrEqual(44);
  await expect(page.locator(".nd-status [data-cell]").filter({ visible: true })).toHaveText(["Opus 5.5", "コンテキスト 252k"]);
  // 送信のキーは、ボタンのツールチップと読み上げの説明で分かる
  await expect(page.getByRole("button", { name: "送る" })).toHaveAccessibleDescription("Enter で送信・Shift+Enter で改行");
  await page.getByRole("button", { name: "詳しく" }).click();
  await expect(page.locator(".nd-status [data-cell]").filter({ visible: true })).toHaveText(["Opus 5.5", "effort high", "コンテキスト 252k", "$1.25", "5 時間 30%", "7 日 36%", /前に更新$/, "Claude Code 2.1.0", "アカウント acme-dev"]);
  await page.screenshot({ path: test.info().outputPath("rows.png") });
});

test("会話の量が運用上限に達すると、故障でないことと次に起きることが入力欄の上に出て、幅 360 でも崩れない（#881）", async ({ page }) => {
  if (page.viewportSize()!.width < 640) await page.setViewportSize({ width: 360, height: 640 });
  await open(page, { background: { count: 3, since: ago(5045) } }, [], { used_tokens: 362000, used_percentage: 36, window_size: 1000000, decide_from: 300000, limit: 350000 });
  const notice = page.locator(".nd-context-limit");
  await expect(notice).toContainText("故障ではありません");
  await expect(notice).toContainText("自動で切り替わり");
  await expect(notice).toContainText("#86・#539・#529");
  await expect(page.locator('.nd-status [data-cell="context"]')).toHaveText(/コンテキスト 362k \/ 350k（上限）/);
  await expect(notice).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".nd-composer-box")).toBeInViewport({ ratio: 1 });
  expect(await notice.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await expect.poll(() => endShown(page)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("limit.png") });
  if (page.viewportSize()!.width >= 640) return;
  await field(page).focus();
  await expect(notice).toBeHidden();
  await field(page).blur();
  await expect(notice).toBeVisible();
});

test("長い文を書いても、入力欄は見えている高さの 3 分の 1 を超えず、中で送る", async ({ page }) => {
  await open(page);
  for (const height of [page.viewportSize()!.height, 500]) {
    await page.setViewportSize({ width: page.viewportSize()!.width, height });
    await field(page).fill("長い文の 1 行\n".repeat(60));
    await expect.poll(async () => (await page.locator(".nd-composer-box").boundingBox())!.height).toBeLessThanOrEqual(height / 3);
    expect(await field(page).evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await expect.poll(() => endShown(page)).toBe(true);
  }
});

test.describe("幅の狭い画面", () => {
  test.beforeEach(({ page }) => test.skip(page.viewportSize()!.width >= 640, "狭い幅だけの形"));

  test("幅 360・高さ 640 で、下に固定される分が 170 px 以下になり、押せる大きさと会話の末尾が見えることを保つ", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await open(page);
    await expect(page.locator('[data-nav="list"]')).toBeVisible();
    expect(await fixedHeight(page)).toBeLessThanOrEqual(170);
    expect(await smallTargets(page)).toEqual([]);
    await expect.poll(() => endShown(page)).toBe(true);
    await page.screenshot({ path: test.info().outputPath("idle.png") });
  });

  test("幅 390・高さ 500 で入力欄に触れている間は、欄とボタンだけを残して 80 px 以下になり、離れると戻る", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 500 });
    await open(page);
    const hidden = [page.locator('[data-nav="list"]'), page.locator(".nd-status"), page.locator(".nd-activity"), page.locator(".nd-queue-band")];
    for (const part of hidden) await expect(part).toBeVisible();
    await field(page).focus();
    for (const part of hidden) await expect(part).toBeHidden();
    expect(await fixedHeight(page)).toBeLessThanOrEqual(80);
    expect(await rows(page)).toEqual(["nd-composer-box"]);
    await expect.poll(() => endShown(page)).toBe(true);
    await page.screenshot({ path: test.info().outputPath("focused.png") });
    await field(page).blur();
    for (const part of hidden) await expect(part).toBeVisible();
    await expect.poll(() => endShown(page)).toBe(true);
  });

  test("応答の途中に触れても、渡る時の案内を残して 80 px 以下になる", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 500 });
    const world = await open(page);
    world.session = { ...world.session, state: { kind: "working", at: ago(0), since: ago(5) } };
    await field(page).focus();
    await expect(page.locator(".nd-composer > p")).toHaveText("処理が終わると渡されます");
    expect(await fixedHeight(page)).toBeLessThanOrEqual(80);
    await page.screenshot({ path: test.info().outputPath("queued.png") });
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
    await page.getByRole("button", { name: "消す" }).click();
    await expect.poll(() => called("local_inputs.withdraw")).toBe(1);
  });
});
