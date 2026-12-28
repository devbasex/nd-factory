import { readFileSync } from "node:fs";
import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import { expect, type Page, test } from "@playwright/test";
import { handedToHuman } from "./support/handed.ts";
import { listOf, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 進捗パネルの整理（#1674）。「実行中 n / 上限」の n を NDF のスロットを使っている ndf run の数とそろえ、CI とマージを待つ実行を別の組に置く。
// 行は id・名前・ラベルの 3 つだけで、リポジトリは枝の見出しにだけ出す。値はどれも作り物。
// ここでは、本物のブラウザーでしか測れない、行の幅と高さだけを確かめる。数・組・ラベルは単体テスト（test/queue-panel.test.tsx）が確かめる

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
    { kind: "release", repo: main, name: "patch", result: "running", reason: "0.4.1 の版上げの PR の CI を待っている", title: null, position: null, waits: null, release_progress: { step: "wait_ci", version: "0.4.1", pr: 1420, started_at: new Date(Date.now() - 12 * 60_000).toISOString() } },
    item(main, 1410, "queued", { position: 1, waits: [{ kind: "slot", issues: [] }] }),
    item(main, 1411, "queued", { position: 2, waits: [{ kind: "slot", issues: [] }] }),
    ...rest.flatMap((repo, i) => [item(repo, 20 + i, "queued", { position: 1, waits: [{ kind: "slot", issues: [] }] }), item(repo, 30 + i, "stuck", { reason: "検査が 3 回落ちた" })]),
  ];
  const runs = [runAt(main, 1401, "build"), runAt(main, 1402, "check"), runAt(main, 1403, "merge"), runAt(main, 1404, "merge")];
  return { machine_id: MACHINE, session_id: SES, queue: { status_version: "1", command: "supervisor", order: true, state: "running", concurrency: 2, running: 2, items, runs }, received_at: new Date().toISOString() };
}

const panel = (page: Page) => page.getByRole("complementary", { name: "進捗" });
const card = (page: Page, name: string) => panel(page).locator(`section[data-card="${name}"]`);

const sampleOf = (op: string): unknown => (JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8")) as { normal: unknown[] }).normal[0];

/** 進捗のパネルを、最も狭い幅で開く。approvals は、待っている承認の行 */
async function open(page: Page, shown: ReturnType<typeof queueOf>, approvals: readonly Record<string, unknown>[] = []): Promise<void> {
  await page.addInitScript(() => window.localStorage.setItem("nd-panel-width", JSON.stringify({ progress: 1 })));
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1", state: { kind: "working", at: new Date().toISOString() } }) });
  world.replies["session_queues.list"] = listOf([handedToHuman(shown)]);
  if (approvals.length > 0) Object.assign(world.replies, { "projects.list": sampleOf("projects.list"), "approvals.list": listOf([...approvals]) });
  // 動いているコンテナ。順番待ちの行に、並び順を動かす持ち手が出る（#1580）
  const at = new Date(Date.now() - 9000_000).toISOString();
  world.replies["session_containers.list"] = listOf([
    { machine_id: MACHINE, session_id: SES, project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000b001", repository: "acme/web", branch: "main", name: null, state: "running", step: null, problem: null, unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: at, updated_at: at },
  ]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
  await expect(card(page, "develop").locator("[data-entry]")).toHaveCount(2);
}

test("パネルを最も狭くしても、行は id・名前・ラベルの 1 行で、名前が 10 文字以上読め、切れた名前の全文をツールチップで読める", async ({ page }, info) => {
  const shown = queueOf(["web", "plugins"]);
  // 次の手順を行の下に出す、運用の Issue（#2513）
  const operation: Item["operation"] = { step: { number: 2, who: "human", text: "ストアの登録ページで、掲載の文と画像を確かめてから送信する", why: "本人の認証と、公開の決定が必要" }, together: [2, 3] };
  await open(page, { ...shown, queue: { ...shown.queue, items: [...shown.queue.items, item("web", 1501, "handed", { operation })] } });
  const body = panel(page);
  await body.locator('section[data-later] > details > summary').evaluateAll((all) => all.forEach((summary) => (summary as HTMLElement).click()));
  const rows = body.locator("[data-entry]");
  await expect(rows.first()).toBeVisible();
  // 持ち手のある順番待ちの行も測る
  await expect(card(page, "before").locator('[data-part="order-handle"]')).toHaveCount(3);
  // ラベルの欄が「対処する」になる、人へ回した失敗の行（#1656）も測る
  await expect(card(page, "failed").locator('[data-part="handle"]')).toHaveCount(1);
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
    // 1 行（押せる大きさの 44 px）に収まり、折り返さない。運用の Issue は次の手順、始めたリリースは進み（#1968）の行を足す
    if (row.key !== "web/#1501" && row.key !== "web/patch") expect(row.lines, row.key!).toBeLessThan(2);
    // リポジトリ名は、名前に持つリリースのほかは行に出さない
    if (row.key !== "web/patch") expect(row.text, row.key!).not.toMatch(/\bweb\b|plugins/);
  }
  // 長い題は「…」で切れ、全文をツールチップで読める
  const long = measured.find((row) => row.key === "web/#1401")!;
  expect(long.cut).toBe(true);
  expect(long.tooltip).toContain(`${TITLE}（1401）`);
  // リポジトリは、組ごとの枝の見出しにだけ出す
  await expect(card(page, "before").locator('[data-part="repo-name"]')).toHaveText(["plugins", "web"]);
  // 始めたリリースの今のステップ・PR・経過時間（#1968）
  const progress = card(page, "release").locator('[data-part="release-progress"]');
  await expect(progress).toContainText("CI 待ち");
  await expect(progress).toContainText("12 分");
  await expect(progress.getByRole("link", { name: "PR #1420" })).toBeVisible();
  await expect(body.locator('[data-part="queue-others"]')).toContainText("ほかに 3 件");
  // 運用の次の手順は行の下に置き、題の幅を削らない
  const step = card(page, "operation").locator('[data-part="row-operation"]');
  await expect(step).toBeVisible();
  expect((await step.boundingBox())!.y).toBeGreaterThanOrEqual((await card(page, "operation").locator('[data-line="title"]').boundingBox())!.y + 10);
  expect(await page.evaluate(() => [document.documentElement, document.querySelector(".nd-panel")!].every((el) => el.scrollWidth <= el.clientWidth))).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await info.attach("progress-rows", { body: await page.screenshot(), contentType: "image/png" });
});

test("設計の承認を待つ行は、パネルを最も狭くしても「設計承認待ち」が切れずに読める（#3097）", async ({ page }, info) => {
  const shown = queueOf(["web"]);
  const github = "acme/web";
  const design = { ...runAt("web", 1405, "build"), github, result: "waiting", step: "approve_design", steps: null };
  const { items } = sampleOf("approvals.list") as { items: Record<string, unknown>[] };
  const sample = items.find((row) => row["gate"] === "design" && row["state"] === "waiting")!;
  const place = { ...(items.find((row) => row["place"] != null)!["place"] as Record<string, unknown>), machine_id: MACHINE, container_id: SES, repository: github };
  await open(page, { ...shown, queue: { ...shown.queue, runs: [...shown.queue.runs, design] } }, [{ ...sample, issues: [`${github}#1405`], answerable: true, triaged_by: null, place }]);
  const row = card(page, "ci_merge").locator('[data-entry="web/#1405"]');
  const tag = row.locator('[data-part="row-tag"]');
  await expect(tag).toHaveText("設計承認待ち");
  await expect(row.locator('[data-part="answer"]')).toBeVisible();
  const [inner, outer] = [(await tag.boundingBox())!, (await row.locator('[data-line="title"]').boundingBox())!];
  expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);
  await expect(panel(page).locator('[data-part="queue-count"]')).toHaveText("実行中 2 / 2");
  await info.attach("progress-design-approval", { body: await page.screenshot(), contentType: "image/png" });
});
