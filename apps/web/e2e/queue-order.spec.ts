import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { menuOutside } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { showChat } from "./support/panel.ts";

// 進捗のパネルの順番待ちの並び順を、ドラッグ（スマートフォンの幅ではタップ）で入れ替える（#1580）。作り物のサーバーが、受けた並び順をキューと
// コンテナの行に返す

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const ORDER = "01935b4e-7c2a-7d10-8f3e-000000000d01";
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const TITLES: Record<string, string> = { "#11": "一覧を直す", "#12": "手順を足す", "#13": "検索を速くする", "#14": "ログインを直す", "#15": "ログインの改善の確かめ" };

const queued = (name: string, position: number) => ({
  kind: "issue",
  repo: "web",
  github: "acme/web",
  name,
  result: "queued",
  reason: null,
  title: TITLES[name] ?? null,
  position,
  waits: [{ kind: "slot", issues: [] }],
});

/** 作り物のサーバーの様子。order は NDF の計画の順番待ちの並び、verdict は次の並び順の指示への NDF の答え */
type Fake = { order: string[]; verdict: "applied" | "failed"; takes: boolean; state: "running" | "stopped"; last: Record<string, unknown> | null; receivedAt: string; release: boolean };

const queueOf = (fake: Fake) => ({
  command: "supervisor",
  status_version: "1",
  state: "running",
  concurrency: 1,
  running: 1,
  ...(fake.takes ? { order: true } : {}),
  items: [
    { kind: "issue", repo: "web", github: "acme/web", name: "#10", result: "running", reason: null, title: "CSV で書き出す", position: null, waits: null },
    { kind: "issue", repo: "web", github: "acme/web", name: "#8", result: "verifying", reason: "check: ci: 一覧が出る", title: "一覧の改善", position: null, waits: null },
    { kind: "issue", repo: "web", github: "acme/web", name: "#9", result: "human_work", reason: "human: 実機で確かめる", title: "ログインの改善", position: null, waits: null },
    // 人の確認を待つ版の確認の Issue（#1659）
    ...(fake.release ? [{ kind: "issue", repo: "web", github: "acme/web", name: "#20", result: "human_work", reason: "human: 実機で確かめる", title: "v1.4.0 の確認", position: null, waits: null, verifies: [9] }] : []),
    ...fake.order.map((name, i) => ({ ...queued(name, i + 1), ...(name === "#15" ? { verifies: [8, 9] } : {}) })),
  ],
  // 元の Issue（#9）は作りが済み、人の確認だけが残る
  runs: [{ repo: "web", github: "acme/web", issue: 9, title: null, result: "partial", step: "close", reason: null, pr: 19, usd: 0, started_at: ago(8000), updated_at: ago(4000), steps: null }],
});

const containerOf = (fake: Fake) => ({
  machine_id: MACHINE,
  session_id: SES,
  project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000b001",
  repository: "acme/web",
  branch: "main",
  name: null,
  state: fake.state,
  step: null,
  problem: null,
  unsaved: null,
  short_id: null,
  repository_facts: null,
  continued_run: null,
  dismissed_runs: [],
  dismissed_items: [],
  consultation: null,
  ...(fake.last === null ? {} : { queue_order: fake.last }),
  created_at: ago(9000),
  updated_at: ago(9000),
});

async function open(page: Page, over: Partial<Fake> = {}): Promise<{ world: LocalWorld; fake: Fake }> {
  const fake: Fake = { order: ["#11", "#12", "#13", "#14"], verdict: "applied", takes: true, state: "running", last: null, receivedAt: ago(5), release: false, ...over };
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", state: { kind: "waiting", at: ago(0) } }) });
  Object.defineProperty(world.replies, "session_containers.list", { enumerable: true, get: () => listOf([containerOf(fake)]) });
  Object.defineProperty(world.replies, "session_queues.list", { enumerable: true, get: () => listOf([{ machine_id: MACHINE, session_id: SES, received_at: fake.receivedAt, queue: queueOf(fake) }]) });
  // nd ランタイムが打って NDF が答えた後の様子を、すぐに返す
  world.replies["session_queue_order.update"] = (item: Record<string, unknown>) => {
    const names = item["names"] as string[];
    const at = new Date(Date.now() - 1000).toISOString();
    if (fake.verdict === "applied") {
      fake.order = [...names];
      fake.receivedAt = new Date().toISOString();
    }
    fake.last = { order_id: ORDER, repo: "web", github: "acme/web", names, state: fake.verdict, problem: fake.verdict === "failed" ? "計画が中断しています" : null, at };
    return { ok: true, item: { session_id: SES, order_id: ORDER } };
  };
  pushLines(world, Array.from({ length: 5 }, (_, i) => humanLine(i)));
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 4");
  await openPanel(page);
  return { world, fake };
}

const panel = (page: Page) => page.getByRole("complementary", { name: "進捗" });
const beforeCard = (page: Page) => panel(page).locator('section[data-card="before"]');
const rows = (page: Page) => beforeCard(page).locator("li[data-entry]");
const rowOf = (page: Page, name: string) => beforeCard(page).locator(`li[data-entry^="web/${name}"]`);
const handleOf = (page: Page, name: string) => rowOf(page, name).locator('[data-part="order-handle"] .nd-menu-button');
const shownOrder = async (page: Page) => (await rows(page).evaluateAll((all) => all.map((li) => li.getAttribute("data-entry")))).map((key) => key?.replace(/^web\//, ""));
const isPhone = (page: Page) => page.viewportSize()!.width < 640;
/** 会話の横にパネルが並ぶ幅か */
const isWide = (page: Page) => page.viewportSize()!.width >= 1024;

/** 進捗のパネルを開く。広い幅では順番待ちがあれば初めから開いている */
async function openPanel(page: Page): Promise<void> {
  await expect(page.locator(".nd-queue-band")).toContainText("順番待ち");
  if (!isWide(page) || !(await panel(page).isVisible())) await page.locator(".nd-queue-open").click();
  await expect(panel(page).locator('[data-part="queue"]')).toBeVisible();
}

/** 持ち手を押して開いた「先頭へ・上へ・下へ」の項目 */
const menuItem = (page: Page, name: string, label: string): Locator => rowOf(page, name).getByRole("button", { name: label });

async function dragTo(page: Page, from: Locator, to: Locator): Promise<void> {
  const a = (await from.boundingBox())!;
  const b = (await to.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 10; i += 1) await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2 + ((b.y - a.y) * i) / 10 - 4);
  await page.mouse.up();
}

test("PC の幅で、順番待ちの行をドラッグで動かすと順が変わり、読み直しても残る", async ({ page }) => {
  test.skip(!isWide(page), "ドラッグは PC の幅で確かめる");
  const { world } = await open(page);
  expect(await shownOrder(page)).toEqual(["#11", "#12", "#13", "#14"]);
  await dragTo(page, handleOf(page, "#13"), rowOf(page, "#11"));
  await expect.poll(() => shownOrder(page)).toEqual(["#13", "#11", "#12", "#14"]);
  // 確認のダイアログを出さず、すぐ渡す
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(world.calls.filter((c) => c.name === "session_queue_order.update").map((c) => c.item)).toEqual([{ machine_id: MACHINE, session_id: SES, repo: "web", names: ["#13", "#11", "#12", "#14"] }]);
  await page.reload();
  await openPanel(page);
  await expect.poll(() => shownOrder(page)).toEqual(["#13", "#11", "#12", "#14"]);
});

test("キーボードだけで、持ち手から「1 つ上へ」「先頭へ」を選んで順を変えられる", async ({ page }) => {
  const { world } = await open(page);
  await handleOf(page, "#12").focus();
  await page.keyboard.press("Enter");
  // 開いた面の項目は矢印キーで移れる。先頭の「先頭へ」から 1 つ下の「1 つ上へ」へ
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(menuItem(page, "#12", "1 つ上へ")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => shownOrder(page)).toEqual(["#12", "#11", "#13", "#14"]);
  // 選んだ後も、動かした行の持ち手にフォーカスが残り、続けて動かせる
  await expect(handleOf(page, "#12")).toBeFocused();
  await handleOf(page, "#13").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowDown");
  await expect(menuItem(page, "#13", "先頭へ")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => shownOrder(page)).toEqual(["#13", "#12", "#11", "#14"]);
  await expect.poll(() => world.calls.filter((c) => c.name === "session_queue_order.update").length).toBe(2);
});

test.describe("タッチの端末", () => {
  test.use({ hasTouch: true });

  test("スマートフォンの幅で、タップだけで順を変えられ、行を押して詳細を開く操作も今のまま使える", async ({ page }) => {
    test.skip(!isPhone(page), "スマートフォンの幅で確かめる");
    await open(page);
    await handleOf(page, "#14").tap();
    await menuItem(page, "#14", "先頭へ").tap();
    await expect.poll(() => shownOrder(page)).toEqual(["#14", "#11", "#12", "#13"]);
    // 押し先は行の題（実行の詳細を開く）で、持ち手とぶつからない
    const target = await handleOf(page, "#11").boundingBox();
    expect(target!.width).toBeGreaterThanOrEqual(44);
    await rowOf(page, "#11").locator(".nd-run-line").tap();
    await expect(page.locator('[data-part="run-detail"]')).toContainText("一覧を直す");
  });
});

test("PC と 390 px の幅で、順番待ちの先頭と末尾の行のメニューの面と項目が窓の中に収まる（#2274）", async ({ page }) => {
  test.skip(!isWide(page) && !isPhone(page), "PC とスマートフォンの幅で確かめる");
  if (isPhone(page)) await page.setViewportSize({ width: 390, height: 780 });
  await open(page);
  for (const name of ["#11", "#14"]) {
    await handleOf(page, name).click();
    expect(await menuOutside(rowOf(page, name).locator(".nd-menu-panel")), name).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(handleOf(page, name)).toBeFocused();
  }
});

test("渡せなかったときは元の順へ戻り、理由が出る", async ({ page }) => {
  await open(page, { verdict: "failed" });
  await handleOf(page, "#13").click();
  await menuItem(page, "#13", "先頭へ").click();
  const problem = beforeCard(page).locator('[data-part="order-problem"]');
  await expect(problem).toContainText("元の順に戻しました", { timeout: 20_000 });
  await expect(problem).toContainText("計画が中断しています");
  expect(await shownOrder(page)).toEqual(["#11", "#12", "#13", "#14"]);
});

test("並び順を受けない前の NDF では、動かす手を出さない", async ({ page }) => {
  await open(page, { takes: false });
  await expect(rows(page)).toHaveCount(4);
  await expect(beforeCard(page).locator('[data-part="order-handle"]')).toHaveCount(0);
});

test("止まったセッションでは、動かす手を出さない", async ({ page }) => {
  await open(page, { state: "stopped" });
  // 止まったセッションの順番待ちは中断として出し、どの組にも持ち手を出さない
  await expect(panel(page).locator('section[data-card="paused"]')).toBeVisible();
  await expect(panel(page).locator('[data-part="order-handle"]')).toHaveCount(0);
});

test("確認の Issue と元の Issue はマージ後の確認に並び、番号のリンクでたどれる。着手前を並べ替えると、順番を待つ確認の Issue は今の場所のまま渡す（#1659・#2035）", async ({ page }, info) => {
  const { world } = await open(page, { release: true, order: ["#11", "#12", "#15", "#13"] });
  expect(await shownOrder(page)).toEqual(["#11", "#12", "#13"]);
  const verify = panel(page).locator('section[data-card="verify"]');
  const verifyRow = (name: string) => verify.locator(`li[data-entry="web/${name}"]`);
  await expect(verify.locator('[data-part="card-name"]')).toHaveText("マージ後の確認 4");
  // 閉じて始まる
  await expect(verifyRow("#15")).toBeHidden();
  await verify.locator(":scope > details > summary").click();
  for (const name of ["#15", "#20", "#9", "#8"]) await expect(verifyRow(name)).toBeVisible();
  await expect(verify.locator('[data-part="order-handle"]')).toHaveCount(0);
  await expect(verifyRow("#15").locator('[data-line="state"]')).toHaveText("確認 · 2 件");
  await expect(verifyRow("#20").locator('[data-line="state"]')).toHaveText("確認 · 1 件");
  await expect(verifyRow("#15").locator('[data-part="verify-tag"]')).toHaveText("#8・#9 の確認");
  // 添えた番号で行がはみ出さず、題も読める幅が残る
  expect(await panel(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  for (const name of ["#15", "#20"]) expect((await verifyRow(name).locator('[data-line="title"]').boundingBox())!.width).toBeGreaterThanOrEqual(48);
  await info.attach("verify-rows", { body: await page.screenshot(), contentType: "image/png" });
  // NDF は順番待ちの全部の名前をそろえて受けるので、確認の Issue も今の場所で渡す
  await handleOf(page, "#13").click();
  await menuItem(page, "#13", "1 つ上へ").click();
  await expect.poll(() => shownOrder(page)).toEqual(["#11", "#13", "#12"]);
  await expect.poll(() => world.calls.filter((c) => c.name === "session_queue_order.update").map((c) => c.item["names"])).toEqual([["#11", "#13", "#15", "#12"]]);
  // 実行の詳細で、何を確認するかと元の Issue を読める
  await verifyRow("#20").locator(".nd-run-line").click();
  const detail = page.locator('[data-part="run-detail"]');
  await expect(detail.locator('[data-part="run-verifies"]')).toHaveText("#9 の確認");
  // 元の Issue の番号は、実行の詳細から GitHub へのリンクでたどれる（行の名前の欄は実行の詳細を開くリンクなので、その中にリンクを置かない）
  await expect(detail.locator('[data-part="run-verifies"]').getByRole("link", { name: "#9" })).toHaveAttribute("href", "https://github.com/acme/web/issues/9");
  await expect(detail.locator('[data-part="run-conditions"] li')).toHaveText(["実機で確かめる"]);
  // 帯の順番待ちは、スロットの空きを待つ行だけを数える
  await showChat(page);
  await expect(page.locator(".nd-queue-band")).toContainText("順番待ち 4");
});
