import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { goOffline, signIn, stubNetwork } from "./support/network.ts";
import { closePanel } from "./support/panel.ts";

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
// 固定の領域に見えている行
const rows = (page: Page) =>
  page.locator(".nd-chat-dock > :not(.nd-composer), .nd-composer > *").evaluateAll((all) =>
    all.filter((e) => e.checkVisibility() && !e.matches(".nd-visually-hidden") && e.getBoundingClientRect().height > 0 && (e.textContent ?? "").trim() !== "").map((e) => e.className),
  );

test("いつもの入力欄のまわりは、裏の作業の 1 行・入力欄・モデルとコンテキストの 1 行だけになる", async ({ page }) => {
  await open(page);
  expect(await rows(page)).toEqual(["nd-activity", "nd-composer-box", "nd-status"]);
  const line = page.locator(".nd-activity");
  await expect(line).toHaveText(/裏で作業中（3 件・1 時間 24 分）$/);
  expect((await line.boundingBox())!.height).toBeLessThanOrEqual(44);
  await expect(page.locator(".nd-status [data-cell]").filter({ visible: true })).toHaveText(["Opus 5.5", "コンテキスト 252k"]);
  // 送信のキーは、ボタンのツールチップと読み上げの説明で分かる
  await expect(page.getByRole("button", { name: "送る" })).toHaveAccessibleDescription("Enter で送信・Shift+Enter で改行");
  await page.getByRole("button", { name: "詳しく" }).click();
  await expect(page.locator(".nd-status [data-cell]").filter({ visible: true })).toHaveText(["Opus 5.5", "コンテキスト 252k", "effort high", "5 時間 30%", "7 日 36%", /前に更新$/, "Claude Code 2.1.0", "アカウント acme-dev"]);
  await page.screenshot({ path: test.info().outputPath("rows.png") });
});

test("会話の量が運用上限に達すると、故障でないことと次に起きることが入力欄の上に出て、幅 360 でも崩れない（#881）", async ({ page }) => {
  if (page.viewportSize()!.width < 640) await page.setViewportSize({ width: 360, height: 640 });
  await open(page, { background: { count: 3, since: ago(5045) } }, [], { used_tokens: 462000, used_percentage: 46, window_size: 1000000, decide_from: 400000, limit: 450000 });
  const notice = page.locator(".nd-context-limit");
  await expect(notice).toContainText("故障ではありません");
  await expect(notice).toContainText("自動で切り替わり");
  await expect(notice).toContainText("#86・#539・#529");
  await expect(page.locator('.nd-status [data-cell="context"]')).toHaveText(/コンテキスト 462k \/ 450k（上限）/);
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

// 入力欄の上の 1 行に出ているもの。2 つ以上なら、決まりに反する
const lines = (page: Page) =>
  page.locator(".nd-activity, .nd-dock-line, .nd-dock-text").evaluateAll((all) => all.filter((e) => e.checkVisibility()).map((e) => (e as HTMLElement).dataset["part"] ?? (e as HTMLElement).dataset["activity"]));
const input = (state: string, over: object = {}) => ({ input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e304", question_id: null, answers: ["届いていない、長い文です。".repeat(8)], state, created_at: ago(60), ...over });
const working = { kind: "working", at: ago(0), since: ago(80) };
const full = { used_tokens: 462000, used_percentage: 46, window_size: 1000000, decide_from: 400000, limit: 450000 };

type Case = { name: string; state?: object; gates?: readonly string[]; inputs?: readonly object[]; context?: object; idle?: boolean; answers: number; line: string | undefined };
const CASES: readonly Case[] = [
  { name: "いつも", idle: true, answers: 0, line: undefined },
  { name: "考えている", state: working, answers: 0, line: "thinking" },
  { name: "裏で作業中", answers: 0, line: "background" },
  { name: "質問待ち", gates: ["ask"], idle: true, answers: 1, line: undefined },
  { name: "承認待ち", gates: ["merge"], idle: true, answers: 1, line: undefined },
  { name: "質問と承認の両方を待ち、裏で作業中", gates: ["merge", "ask"], answers: 2, line: "background" },
  // 送信待ちの文は会話の末尾の行に出すので、欄の上は動いていることのまま（#1044）
  { name: "処理中の送信待ち", state: working, inputs: [input("pending")], answers: 0, line: "thinking" },
  { name: "送信の失敗", inputs: [input("failed", { failure: "not_delivered" }), input("failed", { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e305" })], gates: ["merge"], answers: 1, line: "sent" },
  { name: "コンテキストの上限", context: full, answers: 0, line: "context-limit" },
];

for (const { name, state, gates, inputs, context, idle, answers, line } of CASES) {
  test(`${name}: 入力欄の上は 1 行までで、スマートフォンの幅では下に固定される分が 170 px 以下、触れている間は 100 px 以下になる（#951）`, async ({ page }) => {
    const narrow = page.viewportSize()!.width < 640;
    if (narrow) await page.setViewportSize({ width: 360, height: 640 });
    await open(page, state, inputs, context, { gates: gates ?? [], idle: idle ?? false });
    const answer = page.locator('.nd-queue-band [data-group="answer"]');
    await expect(answer).toHaveText(answers === 0 ? [] : [`回答待ち ${answers}`]);
    await expect.poll(() => lines(page)).toEqual(line === undefined ? [] : [line]);
    await expect(page.locator(".nd-chat-dock")).not.toContainText("回答や対処を待っているもの");
    expect(await smallTargets(page)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect.poll(() => endShown(page)).toBe(true);
    await page.screenshot({ path: test.info().outputPath("idle.png") });
    if (narrow) await expect.poll(() => fixedHeight(page)).toBeLessThanOrEqual(170);
    await field(page).focus();
    if (narrow) await expect.poll(() => fixedHeight(page)).toBeLessThanOrEqual(100);
    // 書き始めても 1 行のまま
    await field(page).fill("続けて");
    expect((await lines(page)).length).toBeLessThanOrEqual(1);
    if (narrow) await expect.poll(() => fixedHeight(page)).toBeLessThanOrEqual(100);
    await page.screenshot({ path: test.info().outputPath("typing.png") });
  });
}

test("上の帯の「回答待ち」を 1 回押すと、待っている承認に答える所が開く。帯のほかの所は進捗を開く（#951）", async ({ page }) => {
  await open(page, {}, [], {}, { gates: ["merge"], idle: false });
  await page.locator('.nd-queue-band [data-group="running"]').click({ force: true });
  await expect(page).toHaveURL(/panel=queue/);
  await closePanel(page);
  await page.getByRole("link", { name: "回答待ち 1" }).click();
  await expect(page).toHaveURL(/\/approvals\?item=approval/);
  await expect(page.locator('main [data-part="detail"]').getByRole("button", { name: "承認", exact: true })).toBeVisible();
});

test.describe("進捗の帯と見出しが一緒に上に留まるページ（#1069）", () => {
  test.beforeEach(async ({ page }) => {
    test.skip(page.viewportSize()!.width < 640, "見出しも留める幅だけ");
    const wide = page.viewportSize()!.width >= 1024;
    if (wide) await page.setViewportSize({ width: 1440, height: 950 });
    await open(page);
    // 横に並ぶ幅では、実行があると進捗のパネルが初めから開いている
    if (wide) {
      await expect(page.locator(".nd-panel")).toBeVisible();
      await closePanel(page);
    }
    await expect(page.locator(".nd-panel")).toHaveCount(0);
  });

  test("見出しの「⋯」をマウスで押すとメニューが開き、進捗のパネルは開かない", async ({ page }) => {
    await page.locator(".nd-local-actions").getByRole("button", { name: "操作" }).click();
    const menu = page.locator(".nd-local-actions .nd-menu-panel:visible");
    await expect(menu).toHaveCount(1);
    // 下の帯に隠れない
    expect(await menu.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
    await page.screenshot({ path: test.info().outputPath("menu.png") });
    await expect(page.locator(".nd-panel")).toHaveCount(0);
  });

  test("「進捗を開く」のリンクの範囲は帯と同じで、帯を押すと進捗のパネルが開く", async ({ page }) => {
    const band = page.locator(".nd-queue-band");
    expect(await page.locator(".nd-queue-open").boundingBox()).toEqual(await band.boundingBox());
    await band.click();
    await expect(page).toHaveURL(/panel=queue/);
    await expect(page.getByRole("complementary", { name: "進捗" })).toBeVisible();
  });

  test("会話の末尾でも途中でも、見出しがヘッダーのすぐ下に、帯が見出しのすぐ下に留まる", async ({ page }) => {
    const edges = () =>
      page.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        // パネルの配置（640 px 以上）では、会話のパネルのタブの列のすぐ下に留める
        const above = document.querySelector(".nd-panels .dv-groupview:has(.nd-local-top) > .dv-tabs-and-actions-container")?.getBoundingClientRect().bottom ?? box(".nd-header").bottom;
        return [box(".nd-local-top").top - above, box(".nd-queue-band").top - box(".nd-local-head").bottom, box(".nd-queue-band").bottom - box(".nd-local-top").bottom].map(Math.round);
      });
    await expect.poll(() => page.evaluate(() => (document.querySelector(".nd-panels .nd-body")?.scrollTop ?? scrollY))).toBeGreaterThan(500);
    expect(await edges()).toEqual([0, 0, 0]);
    await page.evaluate(() => (document.querySelector(".nd-panels .nd-body") ?? window).scrollTo(0, 300));
    // 行の高さが決まるとブラウザーが位置を少し直すので、途中にいることだけを見る
    await expect.poll(() => page.evaluate(() => (document.querySelector(".nd-panels .nd-body")?.scrollTop ?? scrollY) > 200 && (document.querySelector(".nd-panels .nd-body")?.scrollTop ?? scrollY) < 500)).toBe(true);
    expect(await edges()).toEqual([0, 0, 0]);
    await page.screenshot({ path: test.info().outputPath("sticky.png") });
  });
});

test("承認を待つ会話で書き始めると、承認にならないことを 1 行で出し、そこから答える所へ進める。消すと出ない（#951）", async ({ page }) => {
  await open(page, {}, [], {}, { gates: ["merge"], idle: true });
  const note = page.locator('[data-part="not-approval"]');
  await expect(note).toHaveCount(0);
  await expect(field(page)).toHaveAccessibleDescription("ここに入力しても許可や承認にはなりません。");
  await field(page).fill("承認します");
  await expect(note).toContainText("ここでは承認になりません");
  expect((await new AxeBuilder({ page }).include(".nd-chat-dock").include(".nd-queue-band").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  await field(page).fill("");
  await expect(note).toHaveCount(0);
  await field(page).fill("承認します");
  await note.getByRole("link", { name: "回答する" }).click();
  await expect(page).toHaveURL(/\/approvals\?item=approval/);
});

test.describe("幅の狭い画面", () => {
  test.beforeEach(({ page }) => test.skip(page.viewportSize()!.width >= 640, "狭い幅だけの形"));

  test("幅 390・高さ 500 で入力欄に触れている間は、欄とボタンだけを残して 80 px 以下になり、離れると戻る", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 500 });
    await open(page);
    const hidden = [page.locator('[data-nav="list"]'), page.locator(".nd-status"), page.locator(".nd-activity"), page.locator(".nd-queue-band")];
    for (const part of hidden) await expect(part).toBeVisible();
    await field(page).focus();
    for (const part of hidden) await expect(part).toBeHidden();
    await expect.poll(() => fixedHeight(page)).toBeLessThanOrEqual(80);
    expect(await rows(page)).toEqual(["nd-composer-box"]);
    await expect.poll(() => endShown(page)).toBe(true);
    await page.screenshot({ path: test.info().outputPath("focused.png") });
    await field(page).blur();
    for (const part of hidden) await expect(part).toBeVisible();
    await expect.poll(() => endShown(page)).toBe(true);
  });

  test("応答の途中に触れても、渡る時は欄の中の薄い文で 1 行に出て、止めるボタンを残して 100 px 以下になる", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 500 });
    const world = await open(page);
    world.session = { ...world.session, state: { kind: "working", at: ago(0), since: ago(5) } };
    await field(page).focus();
    // スマートフォンの幅では、止めるボタンの下に潜らない短い文にする（#1270）
    await expect(field(page)).toHaveAttribute("placeholder", "返信（次の区切りで）");
    // 幅 360 でも切れない
    await page.setViewportSize({ width: 360, height: 500 });
    const cut = await field(page).evaluate((el: HTMLTextAreaElement) => {
      const style = getComputedStyle(el);
      const context = document.createElement("canvas").getContext("2d")!;
      context.font = `${style.fontSize} ${style.fontFamily}`;
      return context.measureText(el.placeholder).width - (el.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight));
    });
    expect(cut).toBeLessThanOrEqual(0);
    // 止めるボタンは、書いている間も消さない（#2374）
    await expect(page.getByRole("button", { name: "応答を止める" })).toBeInViewport({ ratio: 1 });
    await expect.poll(() => fixedHeight(page)).toBeLessThanOrEqual(100);
    await page.screenshot({ path: test.info().outputPath("queued.png") });
  });

  test("送信に失敗した文を残したままつながらなくなっても、上限と 1 行を守る（#951）", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await open(page, {}, [input("failed", { failure: "unconfirmed" })]);
    await goOffline(page);
    const resend = page.getByRole("button", { name: "もう一度送る" });
    await expect(resend).toBeDisabled();
    await expect(resend).toHaveAccessibleDescription("オンラインになると使えます");
    expect(await lines(page)).toEqual(["sent"]);
    await expect.poll(() => fixedHeight(page)).toBeLessThanOrEqual(170);
    await field(page).focus();
    await expect.poll(() => fixedHeight(page)).toBeLessThanOrEqual(100);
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

test("書きかけの文は、承認待ち・問い合わせへ移って戻っても、入力欄に残る（#1040）", async ({ page }) => {
  await open(page, {}, [], {}, { idle: true });
  await field(page).fill("書きかけの文");
  await page.locator('[data-nav="waiting"]').filter({ visible: true }).click();
  // 640 px 以上では、一覧をサイドバーに出すので、会話の入力欄は書きかけのまま見えている。狭い幅では会話を離れる
  if (page.viewportSize()!.width >= 640) {
    await expect(page.locator('.nd-side-approvals [data-section="waiting"]')).toBeVisible();
    await expect(field(page)).toHaveValue("書きかけの文");
    // 一覧の行と同じくページを移る操作で会話を離れても、戻ると残る
    await page.locator('[data-activity-item="account"]').click();
    await page.locator('.nd-account a[href="/me"]').click();
    await expect(page).toHaveURL("/me");
  } else {
    await expect(page).toHaveURL(/\/approvals/);
    await expect(field(page)).toHaveCount(0);
  }
  await page.goBack();
  await expect(field(page)).toHaveValue("書きかけの文");
});
