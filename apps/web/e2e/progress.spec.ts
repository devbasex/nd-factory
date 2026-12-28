import AxeBuilder from "@axe-core/playwright";
import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { stubUpdateWaiting } from "./support/update-waiting.ts";

// 会話のどこを見ていても見える、ndf run と ndf supervisor の進み（#761）。ここでは、本物のブラウザーでしか測れない、留まる位置・大きさ・配色を確かめる。
// 組・行・文言・リンク・実行の詳細は単体テスト（test/queue-panel.test.tsx・test/github-ref.test.tsx・test/progress-pane.test.tsx）が確かめる

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const LABELS = ["設計を読む", "コードを書く", "検査する", "PR を作る"];

// キューを使わず ndf run だけを流したセッション。at は今の工程の位置
const runOnly = (at: number): { machine_id: string; session_id: string; queue: SessionQueue; received_at: string } => ({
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
        step: `step-${at}`,
        reason: null,
        pr: null,
        usd: 0.5,
        started_at: new Date(Date.now() - 12.5 * 60_000).toISOString(),
        updated_at: new Date().toISOString(),
        steps: LABELS.map((label, i) => ({ id: `step-${i + 1}`, label, state: i + 1 < at ? "done" : i + 1 === at ? "running" : "pending", seconds: null, retries: 0, output: null })),
      },
    ],
  },
  received_at: new Date().toISOString(),
});

const band = (page: Page) => page.locator('[data-part="queue-band"]');
const panel = (page: Page) => page.getByRole("complementary", { name: "進捗" });

async function open(page: Page): Promise<LocalWorld> {
  await page.setViewportSize({ width: 1440, height: 900 });
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1", state: { kind: "working", at: new Date().toISOString() } }) });
  world.replies["session_queues.list"] = listOf([runOnly(2)]);
  pushLines(world, Array.from({ length: 40 }, (_, i) => humanLine(i, "。長い発言です".repeat(20))));
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 39");
  return world;
}

test("会話の末尾を見ている状態で、実行中の件数と今の工程が見え、古い版の知らせが留まっている間も、帯が知らせのすぐ下に見える（#760・#761）", async ({ page }) => {
  const world = await open(page);
  await expect(band(page)).toContainText("実行中 1");
  const atEnd = () => expect.poll(() => page.evaluate(() => document.querySelector(".nd-panels .nd-body")!.scrollTop)).toBeGreaterThan(1000);
  await atEnd();
  // 行のラベル（工程の ID と進み）を、ツールチップで工程の名前を読む（#1674）
  const step = panel(page).locator('[data-entry="-/#569"] .nd-run-label');
  await expect(step).toHaveText("step-2 2/4");
  await expect(step).toHaveAttribute("title", /コードを書く ・ 2 \/ 4/);
  await expect(step).toBeInViewport({ ratio: 1 });
  await expect(band(page).locator('[data-group="running"]')).toBeInViewport({ ratio: 1 });
  // 上に留めた帯が、アプリの見出しの下に隠れていない
  const hit = await band(page).evaluate((el) => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  });
  expect(hit).toBe(true);
  // 帯の横から、下を流れる会話が透けない
  const widths = await band(page).evaluate((el) => [el.getBoundingClientRect().width, el.closest(".nd-local-main")!.getBoundingClientRect().width]);
  expect(widths[0]).toBe(widths[1]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="queue-band"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);

  await stubUpdateWaiting(page);
  // この版では読めない応答を返す
  world.replies["local_inputs.list"] = { unexpected: true };
  await page.reload();
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 39");
  await expect(page.locator(".nd-update")).toBeVisible();
  await atEnd();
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

function crowded() {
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
    ...Array.from({ length: 22 }, (_, i) => item(1000 + i, i % 5 === 0 ? "verifying" : "done", { reason: WHY })),
  ];
  return { ...base, queue: { ...base.queue, status_version: "1", state: "running", concurrency: 2, command: "supervisor", items, runs: [runOf(29, "stopped"), runOf(406, "running"), runOf(407, "running"), runOf(50, "lost")] } };
}

test("Issue が 31 件あっても、一覧は 600 字・900 px に収まり、どの行も 1 行で、見出しをキーボードで開閉でき、ライトとダークの両方の配色で読める（#950・#1103・#1433）", async ({ page }, info) => {
  const world = await open(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  world.replies["session_queues.list"] = listOf([crowded()]);
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  const body = panel(page).locator(".nd-panel-body");
  const card = (name: string) => body.locator(`section[data-card="${name}"]`);
  await expect(body.locator("section[data-card]")).toHaveCount(8);
  // リリース・開発・着手前は開いて、マージ後の確認・状態・開発の流れのカードは見出しだけで閉じて始まる
  const folds = () => body.locator("section[data-card] > details").evaluateAll((all) => all.map((d) => (d as HTMLDetailsElement).open));
  expect(await folds()).toEqual([true, false, true, true, false, false, false, false]);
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
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    expect((await new AxeBuilder({ page }).include(".nd-panel").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id), colorScheme).toEqual([]);
  }

  // どの見出しもキーボードで開閉できる（Enter と Space）
  await card("develop").locator(":scope > details > summary").focus();
  await page.keyboard.press("Space");
  for (const name of ["verify", "done"]) {
    await card(name).locator(":scope > details > summary").focus();
    await page.keyboard.press("Enter");
  }
  expect(await folds()).toEqual([true, true, false, true, false, false, true, false]);
  await expect(card("develop").locator("[data-entry]").first()).toBeHidden();
  await expect(card("done").locator("[data-entry]").first()).toBeVisible();
  await card("verify").locator('[data-entry="acme-app/#629"] .nd-run-line').click();
  const detail = page.getByRole("complementary", { name: "実行の詳細" });
  await expect(detail.locator('[data-part="run-conditions"] li')).toHaveCount(5);
  expect(await fits()).toBe(true);

  // 幅 390 px では、リリース・開発・着手前のカードが 1 画面に収まる
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  await expect(card("develop").locator("[data-entry]")).toHaveCount(2);
  for (const name of ["release", "develop", "before"]) await expect(card(name)).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await info.attach("progress-panel-390", { body: await page.screenshot(), contentType: "image/png" });
});
