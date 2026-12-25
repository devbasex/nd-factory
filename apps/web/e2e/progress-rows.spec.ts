import AxeBuilder from "@axe-core/playwright";
import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import { expect, type Page, test } from "@playwright/test";
import { handedToHuman } from "./support/handed.ts";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { showChat } from "./support/panel.ts";

// 進捗パネルの整理（#1674）。「実行中 n / 上限」の n を NDF のスロットを使っている ndf run の数とそろえ、CI とマージを待つ実行を別の組に置く。
// 行は id・名前・ラベルの 3 つだけで、リポジトリは枝の見出しにだけ出す。値はどれも作り物

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e411";
const IDS = ["build", "check", "approve_merge", "merge", "close"];
const LABELS = ["コードを書く", "検査する", "本番へのマージの承認を待つ", "CI を待ってマージする", "Issue を閉じて片付ける"];
const TITLE = "見積で支払いの組み合わせを選んだときに合計が合わないので、明細ごとに丸めてから足すようにする";

type Item = SessionQueue["items"][number];
const item = (repo: string, n: number, result: string, over: Partial<Item> = {}): Item => ({ kind: "issue", repo, name: `#${n}`, result, reason: null, title: `${TITLE}（${n}）`, position: null, waits: null, ...over });
const runAt = (repo: string, issue: number, at: string): SessionQueue["runs"][number] => ({
  repo,
  issue,
  title: `${TITLE}（${issue}）`,
  result: "running",
  step: at,
  reason: null,
  pr: null,
  usd: 0.5,
  started_at: new Date(Date.now() - 40 * 60_000).toISOString(),
  updated_at: new Date().toISOString(),
  steps: IDS.map((id, i) => ({ id, label: LABELS[i]!, state: i < IDS.indexOf(at) ? "done" : id === at ? "running" : "pending", seconds: null, retries: 0, output: null })),
});

/**
 * 2026-12-21 のオーナーの指摘と同じ形: 上限 2 で、スロットを使う実行 2 件（NDF の metrics.running）と、スロットを返して CI とマージを待つ実行 2 件とリリース 1 件。
 * repos は Issue を置くリポジトリで、2 つ目以降には順番待ちと失敗の行を置く
 */
function queueOf(repos: readonly string[]): { machine_id: string; session_id: string; queue: SessionQueue; received_at: string } {
  const [main = "web", ...rest] = repos;
  const items: Item[] = [
    item(main, 1401, "running"),
    item(main, 1402, "running"),
    item(main, 1403, "running", { reason: "CI を待っている（8 / 10 のチェックが通った）" }),
    item(main, 1404, "running"),
    { kind: "release", repo: main, name: "patch", result: "running", reason: "0.4.1 の版上げの PR の CI を待っている", title: null, position: null, waits: null },
    item(main, 1410, "queued", { position: 1, waits: [{ kind: "slot", issues: [] }] }),
    item(main, 1411, "queued", { position: 2, waits: [{ kind: "slot", issues: [] }] }),
    ...rest.flatMap((repo, i) => [item(repo, 20 + i, "queued", { position: 1, waits: [{ kind: "slot", issues: [] }] }), item(repo, 30 + i, "stuck", { reason: "検査が 3 回落ちた" })]),
  ];
  const runs = [runAt(main, 1401, "build"), runAt(main, 1402, "check"), runAt(main, 1403, "merge"), runAt(main, 1404, "merge")];
  return { machine_id: MACHINE, session_id: SES, queue: { status_version: "1", command: "supervisor", order: true, state: "running", concurrency: 2, running: 2, items, runs }, received_at: new Date().toISOString() };
}

const band = (page: Page) => page.locator('[data-part="queue-band"]');
const panel = (page: Page) => page.getByRole("complementary", { name: "進捗" });
const card = (page: Page, name: string) => panel(page).locator(`section[data-card="${name}"]`);
/** 会話の横にパネルが並ぶ幅か */
const isWide = (page: Page) => page.viewportSize()!.width >= 1024;

/** 進捗のパネルを開く。narrowest は、進捗のパネルを最も狭い幅にする（広い幅だけ。狭い幅ではパネルがウィンドウの幅いっぱいに開く） */
async function open(page: Page, repos: readonly string[], narrowest = false, shown = queueOf(repos)): Promise<LocalWorld> {
  if (narrowest) await page.addInitScript(() => window.localStorage.setItem("nd-panel-width", JSON.stringify({ progress: 1 })));
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1", state: { kind: "working", at: new Date().toISOString() } }) });
  world.replies["session_queues.list"] = listOf([handedToHuman(shown)]);
  // 動いているコンテナ。順番待ちの行に、並び順を動かす持ち手が出る（#1580）
  const at = new Date(Date.now() - 9000_000).toISOString();
  world.replies["session_containers.list"] = listOf([
    { machine_id: MACHINE, session_id: SES, project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000b001", repository: "acme/web", branch: "main", name: null, state: "running", step: null, problem: null, unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: at, updated_at: at },
  ]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  await expect(card(page, "develop").locator("[data-entry]")).toHaveCount(2);
  return world;
}

test("「実行中 n / 上限」の n と開発の行の数と帯の数が、スロットを使う実行の数にそろい、CI とマージを待つ実行は別のカードに並んで上限を超えたと言わない", async ({ page }) => {
  await open(page, ["web"]);
  const body = panel(page);
  await expect(body.locator('[data-part="queue-count"]')).toHaveText("実行中 2 / 2");
  await expect(body.locator('[data-part="queue-over"]')).toHaveCount(0);
  await expect(card(page, "develop").locator('[data-part="card-name"]')).toHaveText("開発 2");
  await expect(card(page, "ci_merge").locator('[data-part="card-name"]')).toHaveText("CI・マージ 2");
  expect(await card(page, "ci_merge").locator("[data-entry]").evaluateAll((all) => all.map((e) => e.getAttribute("data-entry")))).toEqual(["web/#1403", "web/#1404"]);
  expect(await card(page, "release").locator("[data-entry]").evaluateAll((all) => all.map((e) => e.getAttribute("data-entry")))).toEqual(["web/patch"]);
  await expect(card(page, "ci_merge").locator('[data-part="group-note"]')).toContainText("同時実行の上限に数えません");
  // 並び順の持ち手（#1580）は、dnd-kit が持ち手に role="button" を付け、中のメニューのボタンと重なる（nested-interactive）。この Issue の範囲の外なので除いて見る
  const found = await new AxeBuilder({ page }).include(".nd-panel").exclude('[data-part="order-handle"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(found.violations.map((v) => v.id)).toEqual([]);
  // 会話の見出しの帯も同じ数
  await showChat(page);
  await expect(band(page).locator('[data-group="running"]')).toHaveText("実行中 2");
});

for (const [form, repos] of [
  ["リポジトリが 1 つ", ["web"]],
  ["リポジトリが 2 つ", ["web", "plugins"]],
] as const) {
  test(`パネルを最も狭くしても、行は id・名前・ラベルの 1 行で、名前が 10 文字以上読め、切れた名前の全文をツールチップで読める（${form}）`, async ({ page }, info) => {
    await open(page, repos, true);
    const body = panel(page);
    await body.locator('section[data-later] > details > summary').evaluateAll((all) => all.forEach((summary) => (summary as HTMLElement).click()));
    const rows = body.locator("[data-entry]");
    await expect(rows.first()).toBeVisible();
    // 持ち手のある順番待ちの行も測る
    await expect(card(page, "before").locator('[data-part="order-handle"]')).toHaveCount(repos.length + 1);
    // ラベルの欄が「対処する」になる、人へ回した失敗の行（#1656）も測る
    await expect(card(page, "failed").locator('[data-part="handle"]')).toHaveCount(repos.length - 1);
    const measured = await rows.evaluateAll((all) =>
      all.map((row) => {
        const name = row.querySelector<HTMLElement>('[data-line="title"]')!;
        const size = Number.parseFloat(getComputedStyle(name).fontSize);
        return {
          key: row.getAttribute("data-entry"),
          fields: [...row.querySelectorAll("[data-line]")].map((e) => e.getAttribute("data-line")),
          // 全角の 1 文字は 1 em。名前の見えている幅を文字の数にする
          chars: name.getBoundingClientRect().width / size,
          // 押せる大きさ（--size-target-min）の 1 段の高さを 1 行とする
          lines: row.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(row.querySelector(".nd-run-label")!).minBlockSize),
          cut: name.scrollWidth > name.clientWidth,
          tooltip: name.getAttribute("title"),
          text: row.textContent,
        };
      }),
    );
    info.annotations.push({ type: "行の名前の幅（文字）", description: JSON.stringify(measured.map(({ key, chars }) => [key, Math.round(chars * 10) / 10])) });
    for (const row of measured) {
      expect(row.fields, row.key!).toEqual(row.key!.endsWith("/patch") ? ["title", "state"] : ["id", "title", "state"]);
      expect(row.chars, row.key!).toBeGreaterThanOrEqual(10);
      // 1 行（押せる大きさの 44 px）に収まり、折り返さない
      expect(row.lines, row.key!).toBeLessThan(2);
      // リポジトリ名は行に出さない
      expect(row.text, row.key!).not.toMatch(/\bweb\b|plugins/);
    }
    // 長い題は「…」で切れ、全文をツールチップで読める
    const long = measured.find((row) => row.key === "web/#1401")!;
    expect(long.cut).toBe(true);
    expect(long.tooltip).toContain(`${TITLE}（1401）`);
    // リポジトリが 1 つならパネルの頭に 1 回だけ、2 つ以上なら組ごとの枝の見出しにだけ出す
    if (repos.length === 1) {
      await expect(body.locator('[data-part="queue-repo"]')).toHaveText("web");
      await expect(body.locator('[data-part="repo-branch"]')).toHaveCount(0);
    } else {
      await expect(body.locator('[data-part="queue-repo"]')).toHaveCount(0);
      await expect(card(page, "before").locator('[data-part="repo-name"]')).toHaveText(["plugins", "web"]);
    }
    expect(await page.evaluate(() => [document.documentElement, document.querySelector(".nd-panel")!].every((el) => el.scrollWidth <= el.clientWidth))).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
    await info.attach(`progress-rows-${repos.length}`, { body: await page.screenshot(), contentType: "image/png" });
  });
}

test("ラベルを開くと元の状況の文が読め、もう一度押すと閉じる。ラベルは色だけでなく文字を持つ", async ({ page }) => {
  await open(page, ["web"]);
  const row = card(page, "ci_merge").locator('[data-entry="web/#1403"]');
  const label = row.locator(".nd-run-label");
  await expect(label).toHaveText("CI 待ち 4/5");
  await expect(label).toHaveAttribute("title", /CI を待ってマージする/);
  await expect(card(page, "develop").locator('[data-entry="web/#1401"] .nd-run-label')).toHaveText("build 1/5");
  await expect(card(page, "before").locator('[data-entry="web/#1410"] .nd-run-label')).toHaveText("1 番目");
  const text = row.locator('[data-part="row-label-text"]');
  await expect(text).toHaveCount(0);
  await label.click();
  await expect(label).toHaveAttribute("aria-expanded", "true");
  await expect(text).toBeVisible();
  await expect(text).toContainText("CI を待ってマージする");
  await expect(text).toContainText("8 / 10 のチェックが通った");
  // ラベルを押しても、実行の詳細へは移らない
  await expect(page.getByRole("complementary", { name: "実行の詳細" })).toHaveCount(0);
  await label.click();
  await expect(text).toHaveCount(0);
});

test("リポジトリが増えても減っても、行の位置は枝の見出しの分しか動かない", async ({ page }) => {
  const world = await open(page, ["web"]);
  const top = () => card(page, "develop").locator('[data-entry="web/#1401"]').evaluate((el) => el.getBoundingClientRect().top - el.closest(".nd-panel-body")!.getBoundingClientRect().top);
  const before = await top();
  world.replies["session_queues.list"] = listOf([queueOf(["web", "plugins"])]);
  await expect(card(page, "before").locator('[data-part="repo-name"]')).toHaveCount(2, { timeout: 15_000 });
  const head = await card(page, "develop").locator('[data-part="repo-name"]').evaluate((el) => el.getBoundingClientRect().height);
  // 上にあるリリース・CI・マージと、開発のカードの枝の見出しの分だけ下がる
  expect(Math.abs((await top()) - before - 3 * head)).toBeLessThanOrEqual(2);
  world.replies["session_queues.list"] = listOf([queueOf(["web"])]);
  await expect(panel(page).locator('[data-part="repo-branch"]')).toHaveCount(0, { timeout: 15_000 });
  expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2);
  // 枝の有無で、帯と実行中の数は変わらない
  await expect(panel(page).locator('[data-part="queue-count"]')).toHaveText("実行中 2 / 2");
  if (!isWide(page)) return;
  await expect(band(page).locator('[data-group="running"]')).toHaveText("実行中 2");
});

test("工程 merge の中でも、衝突を解いている実行は開発に入り、CI・マージの行は CI を待つのか先のマージを待つのかを出す（#1734）", async ({ page }) => {
  // NDF のスロットの状態（slot）とマージの工程の中の今（merge_phase）を持つ形。#1401 は build、#1402 は merge で衝突を解いている（どちらもスロットを使う）
  const shown = queueOf(["web"]);
  const facts: Readonly<Record<string, Pick<Item, "slot" | "merge_phase">>> = {
    "#1401": { slot: "held" },
    "#1402": { slot: "held", merge_phase: "resolving_conflict" },
    "#1403": { slot: "freed", merge_phase: "waiting_ci" },
    "#1404": { slot: "freed", merge_phase: "waiting_others" },
  };
  const queue: SessionQueue = {
    ...shown.queue,
    items: shown.queue.items.map((one) => ({ ...one, ...facts[one.name] })),
    runs: shown.queue.runs.map((run) => (run.issue === 1402 ? { ...runAt("web", 1402, "merge"), ...facts["#1402"] } : run)),
  };
  await open(page, ["web"], false, { ...shown, queue });
  await expect(panel(page).locator('[data-part="queue-count"]')).toHaveText("実行中 2 / 2");
  await expect(card(page, "develop").locator('[data-entry="web/#1402"] .nd-run-label')).toHaveText("衝突の解消 4/5");
  await expect(card(page, "ci_merge").locator('[data-entry="web/#1403"] .nd-run-label')).toHaveText("CI 待ち 4/5");
  await expect(card(page, "ci_merge").locator('[data-entry="web/#1404"] .nd-run-label')).toHaveText("先のマージ待ち 4/5");
});

test("運用の Issue の行に、状態・次の手順・行う人が出て、詳細で AI が代われない理由を読める。手順が無くても行が崩れない（#2513）", async ({ page }, info) => {
  const shown = queueOf(["web"]);
  const operation: Item["operation"] = { step: { number: 2, who: "human", text: "ストアの登録ページで、掲載の文と画像を確かめてから送信する", why: "本人の認証と、公開の決定が必要" }, together: [2, 3] };
  const items = [...shown.queue.items, item("web", 1501, "handed", { operation }), item("web", 1502, "handed", { operation: { step: null, together: [] } }), item("web", 1503, "handed")];
  await open(page, ["web"], true, { ...shown, queue: { ...shown.queue, items } });
  const rows = card(page, "operation");
  await expect(card(page, "other")).toHaveCount(0);
  await expect(rows.locator("[data-entry] .nd-run-label")).toHaveText(["運用の作業中", "運用の作業中", "運用の作業中"]);
  const next = rows.locator('[data-part="row-operation"]');
  await expect(next).toHaveCount(1);
  await expect(next).toBeVisible();
  await expect(next).toHaveText("次の手順 2（人）: ストアの登録ページで、掲載の文と画像を確かめてから送信する");
  // 次の手順は行の下に置き、題の幅を削らない。手順の無い行は、ほかの行と同じ 1 行に収まる
  const row = rows.locator('[data-entry="web/#1501"]');
  expect((await next.boundingBox())!.y).toBeGreaterThanOrEqual((await row.locator('[data-line="title"]').boundingBox())!.y + 10);
  for (const key of ["web/#1502", "web/#1503"]) expect((await rows.locator(`[data-entry="${key}"]`).boundingBox())!.height).toBeLessThan(88);
  expect(await page.evaluate(() => [document.documentElement, document.querySelector(".nd-panel")!].every((el) => el.scrollWidth <= el.clientWidth))).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await rows.scrollIntoViewIfNeeded();
  await info.attach("operation-rows", { body: await page.screenshot(), contentType: "image/png" });
  await row.locator(".nd-run-line").click();
  const detail = page.locator('[data-part="run-operation"]');
  await expect(detail).toContainText("AI が代われない理由");
  await expect(detail).toContainText("本人の認証と、公開の決定が必要");
});
