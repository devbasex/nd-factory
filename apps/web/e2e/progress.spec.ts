import AxeBuilder from "@axe-core/playwright";
import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";
import { handedToHuman } from "./support/handed.ts";
import { closePanel } from "./support/panel.ts";
import { stubUpdateWaiting } from "./support/update-waiting.ts";

// 会話のどこを見ていても見える、ndf run と ndf supervisor の進み（#761）。広い幅は右のパネル、狭い幅は上に留めた帯で確かめる

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const LABELS = ["設計を読む", "コードを書く", "検査する", "PR を作る"];

// キューを使わず ndf run だけを流したセッション。at は今の工程の位置。null なら、工程ごとの経過を返さない前の NDF
const runOnly = (at: number | null): { machine_id: string; session_id: string; queue: SessionQueue; received_at: string } => ({
  machine_id: MACHINE,
  session_id: SES,
  queue: {
    status_version: "none",
    state: null,
    concurrency: null,
    running: null,
    items: [],
    runs: [
      {
        repo: "-",
        issue: 569,
        title: "一覧の並び順を直す",
        result: "running",
        step: `step-${at ?? 2}`,
        reason: null,
        pr: null,
        usd: 0.5,
        ...(at === null ? {} : { tokens: { used: 1_800_000, cache_read: 42_000_000 } }),
        started_at: new Date(Date.now() - 12.5 * 60_000).toISOString(),
        updated_at: new Date().toISOString(),
        steps: at === null ? null : LABELS.map((label, i) => ({ id: `step-${i + 1}`, label, state: i + 1 < at ? "done" : i + 1 === at ? "running" : "pending", seconds: null, retries: 0, output: null })),
      },
    ],
  },
  received_at: new Date().toISOString(),
});

const band = (page: Page) => page.locator('[data-part="queue-band"]');
const panel = (page: Page) => page.getByRole("complementary", { name: "進捗" });
const row = (page: Page) => panel(page).locator('[data-entry="-/#569"]');
/** 会話の横にパネルが並ぶ幅か */
const isWide = (page: Page) => page.viewportSize()!.width >= 1024;

async function open(page: Page, at: number | null, queue: ReturnType<typeof runOnly> = runOnly(at)): Promise<LocalWorld> {
  if (isWide(page)) await page.setViewportSize({ width: 1440, height: 900 });
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1", state: { kind: "working", at: new Date().toISOString() } }) });
  world.replies["session_queues.list"] = listOf([queue]);
  pushLines(world, Array.from({ length: 40 }, (_, i) => humanLine(i, "。長い発言です".repeat(20))));
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 39");
  return world;
}

test("会話の末尾を見ている状態で、実行中の件数と今の工程が見え、工程が進むと操作なしで変わる", async ({ page }) => {
  const world = await open(page, 2);
  await expect(band(page)).toContainText("実行中 1");
  await expect.poll(() => page.evaluate(() => (document.querySelector(".nd-panels .nd-body")?.scrollTop ?? window.scrollY))).toBeGreaterThan(1000);
  // 広い幅では行のラベル（工程の ID と進み）を、ツールチップで工程の名前を読む（#1674）
  const step = isWide(page) ? row(page).locator(".nd-run-label") : band(page).locator('[data-part="band-step"]');
  if (isWide(page)) {
    await expect(step).toHaveText("step-2 2/4");
    await expect(step).toHaveAttribute("title", /コードを書く ・ 2 \/ 4/);
  } else {
    await expect(step).toContainText("コードを書く");
    await expect(step).toContainText("2 / 4");
  }
  // スマートフォンの幅では、帯は件数だけを出し、今の工程の文は押して開く進捗のパネルで読む（#1270）
  if (page.viewportSize()!.width < 640) await expect(step).toBeHidden();
  else await expect(step).toBeInViewport({ ratio: 1 });
  await expect(band(page).locator('[data-group="running"]')).toBeInViewport({ ratio: 1 });
  if (isWide(page)) await expect(panel(page).locator('section[data-card="develop"] > details > summary')).toContainText("開発 1");
  else await expect(panel(page)).toHaveCount(0);
  // 上に留めた帯が、アプリの見出しの下に隠れていない
  const hit = await band(page).evaluate((el) => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  });
  expect(hit).toBe(true);
  // 帯の横から、下を流れる会話が透けない
  const widths = await band(page).evaluate((el) => [el.getBoundingClientRect().width, el.closest(".nd-local-main")!.getBoundingClientRect().width]);
  expect(widths[0]).toBe(widths[1]);
  if (page.viewportSize()!.width < 640) {
    expect((await band(page).boundingBox())!.height).toBeLessThanOrEqual(56);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="queue-band"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);

  world.replies["session_queues.list"] = listOf([runOnly(3)]);
  if (isWide(page)) {
    await expect(step).toHaveText("step-3 3/4", { timeout: 15_000 });
    await expect(step).toHaveAttribute("title", /検査する ・ 3 \/ 4/);
  } else {
    await expect(step).toContainText("検査する", { timeout: 15_000 });
    await expect(step).toContainText("3 / 4");
  }
});

for (const [name, at, label] of [["今の NDF", 2, "コードを書く"], ["工程ごとの経過を返さない前の NDF", null, "step-2"]] as const) {
  test(`ndf run だけを流したセッションで、題・工程・経過時間が出る（${name}）`, async ({ page }) => {
    await open(page, at);
    if (!isWide(page)) await band(page).click();
    await expect(row(page)).toContainText("#569");
    await expect(row(page)).toContainText("一覧の並び順を直す");
    await expect(row(page)).toContainText(label);
    // 実行中の行を押すと、工程の一覧と経過時間が開き、もう一度押すと閉じる（#1103）
    const steps = row(page).locator('[data-part="row-steps"]');
    await expect(steps).toBeHidden();
    await row(page).locator("summary").click();
    await expect(steps).toBeVisible();
    await expect(steps).toContainText("12 分");
    if (at !== null) await expect(steps.locator("[data-step]")).toHaveText(["設計を読む 完了", "コードを書く 実行中", "検査する 未着手", "PR を作る 未着手"]);
    expect((await new AxeBuilder({ page }).include(".nd-panel").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
    await row(page).locator("summary").click();
    await expect(steps).toBeHidden();
    await row(page).locator("summary").click();
    await row(page).getByRole("link", { name: /詳細を開く/ }).click();
    const detail = page.getByRole("complementary", { name: "実行の詳細" });
    await expect(detail).toContainText("一覧の並び順を直す");
    // トークン量を出し、返さない前の NDF では欄が無い。API 換算のドルはどちらにも出ない（#884）
    await expect(detail.locator('[data-part="run-tokens"]')).toHaveText(at === null ? [] : ["1.8M トークン（ほかにキャッシュの読み取り 42M）"]);
    await expect(detail).not.toContainText("$");
  });
}

test("計画の形の版を読めないと、帯とパネルに、承認を読めないことと更新が要ることが出る（#1608）", async ({ page }) => {
  const base = runOnly(2);
  // 知らない版の計画が、リリースの承認を待っている
  const items: SessionQueue["items"] = [{ kind: "release", repo: "web", name: "minor", result: "asking", reason: "2.4.0 を出しますか", title: null, position: null, waits: null }];
  await open(page, 2, { ...base, queue: { ...base.queue, status_version: "3", state: "running", items } });
  const notice = band(page).locator('[data-group="approvals-unreadable"]');
  await expect(notice).toBeVisible();
  await expect(notice).toBeInViewport();
  // 帯で知らせても、件数は押し出さない
  await expect(band(page).locator('[data-group="running"]')).toBeInViewport({ ratio: 1 });
  if ((await panel(page).count()) === 0) await band(page).click();
  const alert = panel(page).locator('[data-part="approvals-unreadable"]');
  await expect(alert).toContainText("承認を待っているものがあるかもしれません");
  await expect(alert).toContainText("NDF か nd ランタイムを更新してください");
});

test("右のパネルを閉じると、読み直しても閉じたままで、帯からもう一度開ける", async ({ page }) => {
  test.skip(!isWide(page), "初めから開くのは、会話の横に並ぶ幅だけ");
  await open(page, 2);
  await closePanel(page);
  await expect(panel(page)).toHaveCount(0);
  await page.reload();
  await expect(band(page)).toContainText("実行中 1");
  await expect(panel(page)).toHaveCount(0);
  await band(page).click();
  await expect(row(page)).toBeVisible();
  await closePanel(page);
  await band(page).click();
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(row(page)).toBeVisible();
});

test("古い版の知らせが留まっている間も、会話の末尾で、進捗の帯が知らせのすぐ下に見える（#760）", async ({ page }) => {
  const world = await open(page, 2);
  await stubUpdateWaiting(page);
  // この版では読めない応答を返す
  world.replies["local_inputs.list"] = { unexpected: true };
  await page.reload();
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 39");
  await expect(page.locator(".nd-update")).toBeVisible();
  await expect.poll(() => page.evaluate(() => (document.querySelector(".nd-panels .nd-body")?.scrollTop ?? window.scrollY))).toBeGreaterThan(1000);
  const edges = () =>
    page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      // パネルの配置（640 px 以上）では、知らせは会話のパネルのタブの列のすぐ下に留まる
      const above = document.querySelector(".nd-panels .dv-groupview:has(.nd-update) > .dv-tabs-and-actions-container")?.getBoundingClientRect().bottom ?? box(".nd-header").bottom;
      return [box(".nd-header").top, box(".nd-update").top - above, box(".nd-queue-band").top - box(".nd-update").bottom].map(Math.round);
    });
  await expect.poll(edges).toEqual([0, 0, 0]);
});

// 測ったときと同じ構成（#950）。題と理由は、実物と同じくらい長い作り物
const TITLE = "見積で支払いの組み合わせを選んだときに合計が合わないので、明細ごとに丸めてから足すようにする";
const WHY = "human: 検証環境で、スマートフォンの幅のページを開き、行が折り返さないことを目で確かめる（写しを Issue に貼る）";
const GUIDE = "済んだら、その行の先頭を `- [x]` にするか、本文の `## 進行` に結果を書く";

function crowded(doneCount = 22) {
  const base = runOnly(3);
  const runOf = (issue: number, result: string) => ({ ...base.queue.runs[0]!, repo: "acme-app", issue, result, title: TITLE, started_at: new Date(Date.now() - 3.5 * 3_600_000).toISOString() });
  const item = (n: number, result: string, over = {}) => ({ kind: "issue", repo: "acme-app", name: `#${n}`, result, reason: null, title: TITLE, position: null, waits: null, ...over });
  const human = (count: number) => ({ reason: `${Array(count).fill(WHY).join(" / ")} / human: {{null}}。${GUIDE}` });
  const items = [
    { ...item(0, "asking", { reason: "0.0.2 を出すか。".repeat(20), title: null }), kind: "release", name: "patch" },
    // 版の確認の Issue（629）と、人の確認だけが残る元の Issue（630・631）は、マージ後の確認に並ぶ（#2035）
    item(629, "human_work", { ...human(5), verifies: [630, 631] }),
    item(630, "human_work", human(3)),
    item(631, "human_work", human(1)),
    // 人が手を打てる止まりは、レフェリーが直せずに上げたもの（#1330）
    item(29, "escalated", { reason: `止まりが直らない（build: ${"検査が 3 回落ちた。".repeat(20)}）: レフェリーが 2 回捌いても同じ止まりが直らなかった` }),
    item(406, "running"),
    item(407, "running"),
    item(88, "blocked", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/acme-app", number: 87 }] }] }),
    ...Array.from({ length: doneCount }, (_, i) => item(1000 + i, i % 5 === 0 ? "verifying" : "done", { reason: WHY })),
  ];
  return { ...base, queue: { ...base.queue, status_version: "1", state: "running", concurrency: 2, command: "supervisor", items, runs: [runOf(29, "stopped"), runOf(406, "running"), runOf(407, "running"), runOf(50, "lost")] } };
}

test("Issue が 31 件あっても、一覧は 600 字・900 px に収まり、どの行も 1 行で、全文は詳細で読める（#950・#1103・#1433）", async ({ page }, info) => {
  const world = await open(page, 2);
  if (isWide(page)) await page.setViewportSize({ width: 1280, height: 800 });
  world.replies["session_queues.list"] = listOf([crowded()]);
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  const body = panel(page).locator(".nd-panel-body");
  const card = (name: string) => body.locator(`section[data-card="${name}"]`);
  const later = body.locator("section[data-later]");
  const kinds = later.locator('[data-part="card-name"]');
  // 手を打てる失敗と中断も、承認待ち・問い合わせの枠を持たず、状態ごとのカードに並ぶ（#1432・#1433）
  await expect(kinds).toHaveText(["失敗 1", "中断 1", "完了 17"]);
  await expect(body.locator("section[data-card]")).toHaveCount(7);
  for (const [name, count] of [["release", 1], ["verify", 8], ["develop", 2], ["before", 1]] as const) await expect(card(name).locator("[data-entry]")).toHaveCount(count);
  await expect(later.locator("[data-entry]")).toHaveCount(19);
  // リリース・開発・着手前は開いて、マージ後の確認と状態のカードは見出しと件数だけで閉じて始まる
  const folds = () => body.locator("section[data-card] > details").evaluateAll((all) => all.map((d) => (d as HTMLDetailsElement).open));
  expect(await folds()).toEqual([true, false, true, true, false, false, false]);
  await expect(later.locator("[data-entry]:visible")).toHaveCount(0);
  const fits = () => page.evaluate(() => [document.documentElement, document.querySelector(".nd-panel")!].every((el) => el.scrollWidth <= el.clientWidth));
  const size = await body.evaluate((el) => ({ chars: (el as HTMLElement).innerText.replace(/\s/g, "").length, height: el.getBoundingClientRect().height }));
  info.annotations.push({ type: "進捗パネルの大きさ", description: JSON.stringify(size) });
  expect(size.chars).toBeLessThanOrEqual(600);
  expect(size.height).toBeLessThanOrEqual(900);
  expect(await fits()).toBe(true);
  await info.attach("progress-panel", { body: await page.screenshot(), contentType: "image/png" });
  // 行は折り返さず、1 行の高さのまま
  const lines = body.locator("[data-line]:visible");
  expect(await lines.evaluateAll((all) => all.every((el) => el.getBoundingClientRect().height < 2 * Number.parseFloat(getComputedStyle(el).fontSize) * 1.3))).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include(".nd-panel").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);

  // どの見出しもキーボードで開閉でき（Enter と Space）、次の読み取りで件数が変わっても開閉が戻らない
  await card("develop").locator(":scope > details > summary").focus();
  await page.keyboard.press("Space");
  for (const name of ["verify", "done"]) {
    await card(name).locator(":scope > details > summary").focus();
    await page.keyboard.press("Enter");
  }
  expect(await folds()).toEqual([true, true, false, true, false, false, true]);
  await expect(card("develop").locator("[data-entry]").first()).toBeHidden();
  await expect(card("done").locator("[data-entry]").first()).toBeVisible();
  // リリースの行は、何の行か分かる（#992）。答えられる承認の行が無いので、「回答する」は出さない（#1432・#2095）
  await expect(card("release").locator('[data-entry="acme-app/patch"]')).toContainText("リリース（patch）");
  await expect(card("release").locator('[data-entry="acme-app/patch"] [data-part="answer"]')).toHaveCount(0);
  world.replies["session_queues.list"] = listOf([crowded(23)]);
  await expect(card("done").locator('[data-part="card-name"]')).toHaveText("完了 18", { timeout: 15_000 });
  expect(await folds()).toEqual([true, true, false, true, false, false, true]);
  expect(await fits()).toBe(true);

  await expect(card("verify").locator('[data-entry="acme-app/#631"]')).toBeVisible();
  await expect(card("verify").locator('[data-entry="acme-app/#629"] [data-line="state"]')).toHaveText("確認 · 2 件");
  await card("verify").locator('[data-entry="acme-app/#629"] .nd-run-line').click();
  const detail = page.getByRole("complementary", { name: "実行の詳細" });
  await expect(detail.locator('[data-part="run-conditions"] li')).toHaveCount(5);
  await expect(detail).toContainText("写しを Issue に貼る");
  for (const noise of ["human:", "{{", "行の先頭を"]) await expect(detail).not.toContainText(noise);
  expect(await fits()).toBe(true);
  await info.attach("run-detail", { body: await page.screenshot(), contentType: "image/png" });
});

for (const [locale, name, unread, closed] of [["ja", "進捗", "タイトルを読めませんでした", "Issue はクローズ済み"], ["en", "Progress", "Could not read the title", "The issue is closed"]] as const) {
  test(`題を読めない行は番号だけにせず、その旨を出す。閉じた Issue の実行は中断に残らない（#2277。${locale}）`, async ({ page }) => {
    const world = await open(page, 2);
    const base = runOnly(3);
    const runOf = (issue: number, result: string, over = {}) => ({ ...base.queue.runs[0]!, repo: "acme-app", issue, result, title: null, ...over });
    world.replies["session_queues.list"] = listOf([{ ...base, queue: { ...base.queue, runs: [runOf(1, "stopped_by_user", { settled: false }), runOf(2, "stopped_by_user", { settled: true, title: TITLE }), runOf(3, "done")] } }]);
    world.replies["users.get"] = { ok: true, item: { ...SELF, locale } };
    await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
    const queue = page.getByRole("complementary", { name, exact: true });
    const card = (group: string) => queue.locator(`section[data-card="${group}"]`);
    for (const group of ["paused", "done"]) await card(group).locator(":scope > details > summary").click();
    await expect(card("paused").locator("[data-entry]")).toHaveCount(1);
    await expect(card("paused").locator('[data-entry="acme-app/#1"] [data-line="title"]')).toHaveText(unread);
    await expect(card("done").locator('[data-entry="acme-app/#3"] [data-line="title"]')).toHaveText(unread);
    await expect(card("done").locator('[data-entry="acme-app/#2"]')).toContainText(TITLE);
    await expect(card("done").locator('[data-entry="acme-app/#2"]')).toContainText(closed);
    // 実行の詳細の見出しも、番号だけにしない
    await card("paused").locator('[data-entry="acme-app/#1"] .nd-run-line').click();
    await expect(page.locator('[data-part="run-detail"] h3')).toContainText(unread);
  });
}

const REASONS = {
  ja: { no_cli: "redmine-cli が見つからない", auth: "Redmine の認証に失敗した", forbidden: "チケットを見る権限が無い", connect: "Redmine に接続できない", not_found: "チケットが見つからない", other: "Redmine からタイトルを読めませんでした" },
  en: { no_cli: "redmine-cli was not found", auth: "Redmine authentication failed", forbidden: "do not have permission", connect: "Redmine could not be reached", not_found: "no ticket with this number", other: "could not be read from Redmine" },
} as const;
for (const [locale, name] of [["ja", "進捗"], ["en", "Progress"]] as const) {
  test(`Redmine のチケットの題を読めない行は、ラベルを開いた補足と実行の詳細に理由を出す（#2440。${locale}）`, async ({ page }) => {
    const world = await open(page, 2);
    const base = runOnly(3);
    const reasons = Object.entries(REASONS[locale]);
    const runs = reasons.map(([reason], i) => ({ ...base.queue.runs[0]!, repo: "acme-app", issue: i + 1, result: "done", title: null, title_missing: reason as keyof typeof REASONS.ja, tracker: { kind: "redmine" as const, url: "https://redmine.example.com" } }));
    world.replies["session_queues.list"] = listOf([{ ...base, queue: { ...base.queue, runs } }]);
    world.replies["users.get"] = { ok: true, item: { ...SELF, locale } };
    await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
    const done = page.getByRole("complementary", { name, exact: true }).locator('section[data-card="done"]');
    await done.locator(":scope > details > summary").click();
    for (const [i, [, text]] of reasons.entries()) {
      const row = done.locator(`[data-entry="acme-app/#${i + 1}"]`);
      await row.locator(".nd-run-label").click();
      await expect(row.locator('[data-part="row-label-text"]')).toContainText(text);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await done.locator('[data-entry="acme-app/#2"] .nd-run-line').click();
    await expect(page.locator('[data-part="run-detail"] [data-part="title-missing"]')).toContainText(REASONS[locale].auth);
  });
}

test("幅 390 px で、リリース・開発・着手前のカードが 1 画面に収まる（#1103・#1432・#2035）", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const world = await open(page, 2);
  world.replies["session_queues.list"] = listOf([crowded()]);
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  const body = panel(page).locator(".nd-panel-body");
  await expect(body.locator('section[data-card="develop"] [data-entry]')).toHaveCount(2);
  for (const name of ["release", "develop", "before"]) await expect(body.locator(`section[data-card="${name}"]`)).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await info.attach("progress-panel-390", { body: await page.screenshot(), contentType: "image/png" });
});

test("カードが枠と見出しの帯で区切られ、承認待ち・問い合わせの枠と強い色を持たず、人へ回した失敗に「対処する」があり、ライトとダークの両方の配色で読める（#1103・#1165・#1432・#1433・#1656）", async ({ page }, info) => {
  const world = await open(page, 2);
  world.replies["session_queues.list"] = listOf([handedToHuman(crowded())]);
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  const body = panel(page).locator(".nd-panel-body");
  await expect(body.locator("section[data-card]")).toHaveCount(7);
  expect(await body.locator("section[data-card]").evaluateAll((all) => all.map((el) => el.getAttribute("aria-label")))).toEqual(["リリース", "マージ後の確認", "開発", "着手前", "失敗", "中断", "完了"]);
  await expect(body).not.toContainText("承認待ち・問い合わせ");
  // 手を打てる失敗の行に、「承認待ち・問い合わせ」の同じ行を開く入口がある
  await body.locator('section[data-card="failed"] > details > summary').click();
  await expect(body.locator('[data-entry="acme-app/#29"]').getByRole("link", { name: /^対処する/ })).toHaveAttribute("href", `/approvals?item=${encodeURIComponent(`failure:${MACHINE}/${SES}/acme-app#29`)}`);
  const looks = () =>
    body.evaluate((el) =>
      Object.fromEntries(
        ["develop", "before", "done"].map((card) => {
          const section = el.querySelector(`section[data-card="${card}"]`)!;
          const head = section.querySelector(":scope > details > summary")!;
          const style = getComputedStyle(head);
          const box = getComputedStyle(section);
          return [card, { frame: box.borderTopWidth, line: box.borderInlineStartWidth, band: style.backgroundColor, weight: Number(style.fontWeight) }];
        }),
      ),
    );
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const look = await looks();
    // どのカードも枠の線と、塗った見出しの帯で区切る。左の太い線はどのカードにも無い
    for (const card of ["develop", "before", "done"]) {
      expect(look[card]!.frame).toBe("1px");
      expect(look[card]!.line).toBe("1px");
      expect(look[card]!.band).not.toMatch(/^rgba\(0, 0, 0, 0\)$|^transparent$/);
    }
    // 見出しの濃さ: 工程のカードは太く、状態のカードは普通の文字
    expect([look.develop!.weight, look.done!.weight]).toEqual([600, 400]);
    expect((await new AxeBuilder({ page }).include(".nd-panel").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
    await info.attach(`progress-panel-${colorScheme}`, { body: await page.screenshot(), contentType: "image/png" });
  }
});

test("レフェリーが捌いている止まりは、「対処する」を添えず、進捗に失敗として並び、実行の詳細で理由と受け持つ者を読める（#1330・#1507）", async ({ page }) => {
  const world = await open(page, 2);
  const base = runOnly(3);
  const reason = "検査が 3 回落ちた: expected 1 / received 2";
  const items = [{ kind: "issue", repo: "acme-app", name: "#31", result: "stuck", reason, title: "一覧の絞り込みを直す", position: null, waits: null, since: new Date().toISOString() }];
  const runs = [{ ...base.queue.runs[0]!, repo: "acme-app", issue: 31, result: "stopped", step: "step-3", reason, settled: false }];
  world.replies["session_queues.list"] = listOf([{ ...base, queue: { ...base.queue, status_version: "1", state: "running", concurrency: 2, command: "supervisor", items, runs } }]);
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  const body = panel(page).locator(".nd-panel-body");
  const card = (name: string) => body.locator(`section[data-card="${name}"]`);
  await expect(body.locator('section[data-later] [data-part="card-name"]')).toHaveText(["失敗 1"]);
  await expect(body.locator('[data-part="handle"]')).toHaveCount(0);
  await card("failed").locator(":scope > details > summary").click();
  await expect(card("failed").locator('[data-entry="acme-app/#31"]')).toContainText("レフェリーが対応中");
  await card("failed").getByRole("link", { name: /^#31/ }).click();
  const detail = page.getByRole("complementary", { name: "実行の詳細" });
  await expect(detail.locator(".nd-run-reason")).toHaveText(`理由: ${reason}`);
  await expect(detail.locator('[data-part="run-holder"]')).toContainText("受け持ち: レフェリー");
  // 人が手を打つ入口（会話に対処を頼む・対処済みにする）を出さない
  await expect(detail.getByRole("button", { name: "会話に対処を頼む" })).toHaveCount(0);
});

// GitHub の owner/name を持つ行（今の nd ランタイム）・サブリポジトリの行・owner/name の分からない古い行（#1153）
function linked() {
  const base = runOnly(3);
  const item = (repo: string, n: number, result: string, over = {}) => ({ kind: "issue", repo, name: `#${n}`, result, reason: null, title: `題 ${n}`, position: null, waits: null, ...over });
  const items = [
    item("acme-app", 1023, "blocked", { github: "acme/acme-app", reason: "#1004 を先に直す", waits: [{ kind: "blocked_by", issues: [{ repo: "acme/acme-app", number: 1045 }] }] }),
    item("plugins", 6, "queued", { github: "acme/plugins", position: 1 }),
    item("legacy", 7, "queued", { position: 2 }),
  ];
  const runs = [{ ...base.queue.runs[0]!, repo: "acme-app", github: "acme/acme-app", issue: 1023, result: "stopped", pr: 1029 }];
  return { ...base, queue: { ...base.queue, status_version: "1", state: "running", concurrency: 2, command: "supervisor", items, runs } };
}

test("進捗の行・実行の詳細の題と PR・待ちの理由・理由の文の番号が、その行のリポジトリの GitHub へのリンクになり、押しても実行の詳細へ移らない（#1153）", async ({ page, context }) => {
  const world = await open(page, 2);
  world.replies["session_queues.list"] = listOf([linked()]);
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  const body = panel(page).locator(".nd-panel-body");
  const ref = (key: string) => body.locator(`[data-entry="${key}"] a[data-github-ref]`);
  // サブリポジトリの行は、そのリポジトリを指す。owner/name の分からない古い行は、文字だけで出す
  await expect(ref("plugins/#6")).toHaveAttribute("href", "https://github.com/acme/plugins/issues/6");
  await expect(ref("legacy/#7")).toHaveCount(0);
  await expect(body.locator('[data-entry="legacy/#7"]')).toContainText("#7");
  // 前工程を待つ行は、着手前のカードの 1 行にたたんである
  await body.locator('[data-part="before-held"] > summary').click();
  const main = ref("acme-app/#1023");
  await expect(main).toHaveAttribute("href", "https://github.com/acme/acme-app/issues/1023");
  await expect(main).toHaveAttribute("target", "_blank");
  expect(await smallTargets(page)).toEqual([]);

  // 押すと新しいタブで GitHub を開き、行の押し先（実行の詳細）へは移らない
  await context.route("https://github.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>GitHub</title>" }));
  const opened = context.waitForEvent("page");
  await main.click();
  const tab = await opened;
  expect(tab.url()).toBe("https://github.com/acme/acme-app/issues/1023");
  await tab.close();
  await expect(page).toHaveURL(/panel=queue/);
  await expect(page.getByRole("complementary", { name: "実行の詳細" })).toHaveCount(0);

  // 行の残りを押すと、実行の詳細を開く。題・PR・待ちの理由・理由の文の番号も、リンクになる
  await body.locator('[data-entry="acme-app/#1023"] .nd-run-line').click();
  const detail = page.getByRole("complementary", { name: "実行の詳細" });
  const hrefs = () => detail.locator("a[data-github-ref]").evaluateAll((all) => all.map((a) => [a.textContent, a.getAttribute("href")]));
  await expect.poll(hrefs).toEqual([
    ["#1023", "https://github.com/acme/acme-app/issues/1023"],
    ["#1045", "https://github.com/acme/acme-app/issues/1045"],
    ["PR #1029", "https://github.com/acme/acme-app/issues/1029"],
    ["#1004", "https://github.com/acme/acme-app/issues/1004"],
  ]);
  expect((await new AxeBuilder({ page }).include(".nd-panel").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
});

test("6 件以上の実行があっても、実行の詳細を開いた 1 件は、開いた実行を添えて読み、届いた工程ごとの経過を出す。版のせいにする文は出さない（#1371）", async ({ page }) => {
  const world = await open(page, 2);
  const base = runOnly(2);
  const first = base.queue.runs[0]!;
  // 動いている 6 件と、工程ごとの経過をまだ読んでいない終わった 1 件
  const runsWith = (steps: typeof first.steps) => ({
    ...base,
    queue: {
      ...base.queue,
      runs: [...[1, 2, 3, 4, 5, 6].map((n) => ({ ...first, issue: 600 + n })), { ...first, issue: 569, result: "done", step: "close", steps, ...(steps === null ? { steps_missing: "not_read" } : {}) }],
    },
  });
  world.replies["session_queues.list"] = listOf([runsWith(null)]);
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=run&repo=-&issue=569`);
  const detail = page.getByRole("complementary", { name: "実行の詳細" });
  await expect(detail.locator('[data-part="run-steps-loading"]')).toBeVisible();
  await expect(detail.locator('[data-part="run-no-steps"]')).toHaveCount(0);
  expect(world.calls.filter((c) => c.name === "session_queues.list").map((c) => c.item)).toContainEqual({ machine_id: MACHINE, session_id: SES, run: { repo: "-", issue: 569 } });
  // nd ランタイムが読んで届いたら、操作なしで工程ごとの経過に替わる
  world.replies["session_queues.list"] = listOf([runsWith(first.steps)]);
  await expect(detail.locator('[data-part="run-steps"] [data-step]')).toHaveCount(4, { timeout: 15_000 });
  await expect(detail.locator('[data-part="run-steps-loading"]')).toHaveCount(0);
});

// ほかの PC が流している Issue を、NDF が順番待ちの項目（other_machine）と locked の項目の 2 つで返すセッション（#1658）
function elsewhere() {
  const base = runOnly(2);
  const item = (n: number, result: string, over = {}) => ({ kind: "issue", repo: "plugins", github: "acme/plugins", name: `#${n}`, result, reason: null, title: `題 ${n}`, position: null, waits: null, ...over });
  const twin = (n: number, step: string) => [
    item(n, "queued", { position: 1, waits: [{ kind: "other_machine", issues: [] }] }),
    item(n, "locked", { reason: `他のマシン pc-2 が流している（工程: ${step}・最後に進んだ時刻: 不明）`, holder: { step } }),
  ];
  const items = [item(569, "running"), ...twin(6674, "merge"), ...twin(6675, "merge"), item(6680, "queued", { position: 2, waits: [{ kind: "slot", issues: [] }] })];
  const runs = [{ ...base.queue.runs[0]!, repo: "plugins", github: "acme/plugins" }];
  return { ...base, queue: { ...base.queue, status_version: "1", state: "running", concurrency: 2, command: "supervisor", order: true, items, runs } };
}

test("ほかの PC が流している Issue は、「ほかの PC が実行中」の組に 1 行ずつ工程を添えて出し、開発・着手前と実行中の数に入れない（#1658・#1674）", async ({ page }) => {
  const world = await open(page, 2);
  world.replies["session_queues.list"] = listOf([elsewhere()]);
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  const body = panel(page).locator(".nd-panel-body");
  const card = (name: string) => body.locator(`section[data-card="${name}"]`);
  await expect(card("develop").locator("[data-entry]")).toHaveCount(1);
  await card("elsewhere").locator(":scope > details > summary").click();
  await expect(card("elsewhere").locator("[data-entry]")).toHaveCount(2);
  for (const n of [6674, 6675]) {
    const one = body.locator(`[data-entry="plugins/#${n}"]`);
    await expect(one).toHaveCount(1);
    await expect(card("elsewhere").locator(`[data-entry="plugins/#${n}"] [data-line="state"]`)).toHaveText("ほかの PC が実行中 ・ merge");
    await expect(one.locator('[data-part="order-handle"]')).toHaveCount(0);
  }
  await expect(card("before").locator("[data-entry]")).toHaveCount(1);
  await expect(card("before").locator('[data-entry="plugins/#6680"]')).toBeVisible();
  await expect(body.locator('[data-part="queue-count"]')).toHaveText("実行中 1 / 2");
  await expect(body.locator('[data-part="queue-over"]')).toHaveCount(0);
  expect(await smallTargets(page)).toEqual([]);
});

// リリースに近い工程から順にカードを並べる（#2035）。全部の工程に行がある形と、リリース・マージ後の確認・CI・マージに行が無い形
function staged(full: boolean) {
  const base = runOnly(3);
  const item = (n: number, result: string, over = {}) => ({ kind: "issue", repo: "acme-app", name: `#${n}`, result, reason: null, title: `題 ${n}`, position: null, waits: null, ...over });
  const runAt = (issue: number, step: string) => ({ ...base.queue.runs[0]!, repo: "acme-app", issue, step, steps: null });
  const waiting = [
    item(1, "waiting_on"),
    item(2, "blocked", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/acme-app", number: 5 }] }] }),
    item(3, "queued", { position: 1 }),
    item(4, "queued", { position: 2 }),
  ];
  const later = [
    { ...item(0, "asking"), kind: "release", name: "patch" },
    item(9, "queued", { position: 3, verifies: [8] }),
    item(5, "running", { slot: "freed" }),
    item(6, "running", { slot: "held" }),
    item(7, "running", { slot: "held" }),
  ];
  const runs = full ? [runAt(5, "merge"), runAt(6, "build"), runAt(7, "review")] : [];
  return { ...base, queue: { ...base.queue, status_version: "1", state: "running", concurrency: 2, command: "supervisor", items: [...waiting, ...(full ? later : [])], runs } };
}

test("カードがリリースに近い工程から順に並び、行の無い工程は出ない。着手前の条件を待つものは件数つきの 1 行で上に置かれ、押すと開く（#2035）", async ({ page }, info) => {
  const world = await open(page, 2);
  world.replies["session_queues.list"] = listOf([staged(true)]);
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  const body = panel(page).locator(".nd-panel-body");
  const names = body.locator('section[data-card] [data-part="card-name"]');
  await expect(names).toHaveText(["リリース 1", "マージ後の確認 1", "CI・マージ 1", "開発 2", "着手前 4"]);
  const tops = await body.locator("section[data-card]").evaluateAll((all) => all.map((el) => el.getBoundingClientRect().top));
  expect(tops).toEqual([...tops].sort((a, b) => a - b));
  // 開発の中は、工程が先に進んだもの（review）が上
  expect(await body.locator('section[data-card="develop"] [data-entry]').evaluateAll((all) => all.map((el) => el.getAttribute("data-entry")))).toEqual(["acme-app/#7", "acme-app/#6"]);
  await expect(body.locator('[data-part="queue-count"]')).toHaveText("実行中 2 / 2");

  const before = body.locator('section[data-card="before"]');
  const held = before.locator('[data-part="before-held"]');
  await expect(held.locator("summary")).toHaveText("条件を待つ Issue 2");
  await expect(before.locator("[data-entry]:visible")).toHaveCount(2);
  const topOf = async (key: string) => (await before.locator(`[data-entry="${key}"]`).boundingBox())!.y;
  expect((await held.boundingBox())!.y).toBeLessThan(await topOf("acme-app/#3"));
  await held.locator("summary").click();
  await expect(before.locator("[data-entry]:visible")).toHaveCount(4);
  expect(await topOf("acme-app/#1")).toBeLessThan(await topOf("acme-app/#3"));
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include(".nd-panel").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  await info.attach("progress-stages", { body: await page.screenshot(), contentType: "image/png" });

  world.replies["session_queues.list"] = listOf([staged(false)]);
  await expect(names).toHaveText(["開発 0", "着手前 4"], { timeout: 15_000 });
  // 開いた条件の行は、読み直しても閉じない
  await expect(before.locator("[data-entry]:visible")).toHaveCount(4);
});

test("管理先が Redmine のリポジトリの行は、番号を #R番号 と出して Redmine のチケットを開き、PR は GitHub を開く。GitHub で管理するリポジトリの行は変わらない（#2357）", async ({ page, context }) => {
  const world = await open(page, 2);
  const base = linked();
  const tracker = { kind: "redmine" as const, url: "https://redmine.example.com" };
  const redmineOf = <T extends { repo: string; title?: string | null }>(row: T): T => (row.repo === "acme-app" ? { ...row, title: "見積の丸めを直す", tracker } : row);
  world.replies["session_queues.list"] = listOf([{ ...base, queue: { ...base.queue, items: base.queue.items.map(redmineOf), runs: base.queue.runs.map(redmineOf) } }]);
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  const body = panel(page).locator(".nd-panel-body");
  await body.locator('[data-part="before-held"] > summary').click();
  const row = body.locator('[data-entry="acme-app/#1023"]');
  await expect(row).toContainText("見積の丸めを直す");
  const ticket = row.locator("a[data-redmine-ref]");
  await expect(ticket).toHaveText("#R1023");
  await expect(row.locator("a[data-github-ref]")).toHaveCount(0);
  await expect(body.locator('[data-entry="plugins/#6"] a[data-github-ref]')).toHaveText("#6");
  expect(await smallTargets(page)).toEqual([]);

  // 押すと新しいタブで開き、行の押し先（実行の詳細）へは移らない
  for (const host of ["https://redmine.example.com/**", "https://github.com/**"]) await context.route(host, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>opened</title>" }));
  const opens = async (link: typeof ticket): Promise<string> => {
    const opened = context.waitForEvent("page");
    await link.click();
    const tab = await opened;
    const url = tab.url();
    await tab.close();
    return url;
  };
  expect(await opens(ticket)).toBe("https://redmine.example.com/issues/1023");
  await expect(page).toHaveURL(/panel=queue/);

  await row.locator(".nd-run-line").click();
  const detail = page.getByRole("complementary", { name: "実行の詳細" });
  await expect(detail.locator("h3")).toHaveText("#R1023 見積の丸めを直す");
  expect(await opens(detail.locator('[data-part="run-pr"] a'))).toBe("https://github.com/acme/acme-app/issues/1029");
});
