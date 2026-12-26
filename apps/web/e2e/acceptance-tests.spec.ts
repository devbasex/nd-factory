import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, receive, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 進捗のパネルの「受け入れテスト」のカード（#2522）と、そこから開く詳細（#2718。docs/nd-factory/human-checks.md の「テストで確かめること」）。
// 並びの細かい決まり・英語・端末に残した一覧は単体テスト（test/acceptance-tests.test.tsx・test/acceptance-detail.test.tsx）が確かめる

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const NOW = new Date().toISOString();

type Wait = { for: "release" | "delivery" | "ai_check"; note: string | null };
const testOf = (issue: number, waiting: Wait | null = null) => ({
  test_id: `t-${issue}`,
  issue,
  title: `題 ${issue}`,
  url: `https://github.com/acme/web/issues/${issue}`,
  check: `スマートフォンで通知を押すと、その承認待ちの詳細が開き、前に見ていた一覧へ戻れること（${issue}）`,
  environment: { place: issue % 2 === 0 ? "phone" : "pc_browser", os: null, note: null },
  steps: null as { open: string; do: string; expect: string } | null,
  document: null,
  waiting,
  truncated: [],
  started: null,
  delivery: null,
  approval_id: null,
});
type Listed = ReturnType<typeof testOf>;
const testsReply = (tests: Listed[], rest = 0) => listOf([{ machine_id: MACHINE, session_id: SES, github: "acme/web", read_at: NOW, total: tests.length + rest, url: "https://github.com/acme/web/issues", rest, tests }]);

const item = (issue: number, result: string) => ({ kind: "issue", repo: "web", github: "acme/web", name: `#${issue}`, result, reason: null, title: `題 ${issue}`, position: null, waits: null });
const RELEASE = { kind: "release", repo: "web", github: "acme/web", name: "patch", result: "asking", reason: "出すか", title: null, position: null, waits: null };
// 作りの実行の記録がある Issue だけが「マージ後の確認」に並ぶ
const runOf = (issue: number) => ({ repo: "web", issue, title: `題 ${issue}`, result: "done", step: null, reason: null, pr: null, usd: 0, started_at: NOW, updated_at: NOW, steps: null });

const panel = (page: Page) => page.getByRole("complementary", { name: "進捗" });
const card = (page: Page) => panel(page).getByRole("region", { name: "受け入れテスト" });
const verify = (page: Page) => panel(page).locator('section[data-card="verify"]');
const rows = (page: Page) => card(page).locator("[data-test]");
const cards = (page: Page) => panel(page).locator("section[data-card]").evaluateAll((all) => all.map((one) => one.getAttribute("data-card")));

async function open(page: Page, tests: Listed[], { on = true, rest = 0, issues = [1, 2], start = "progress" }: { on?: boolean; rest?: number; issues?: number[]; start?: "talk" | "progress" | `?${string}` } = {}): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", state: { kind: "waiting", at: NOW } }) });
  world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "acceptance_tests", on }] } };
  world.replies["session_queues.list"] = listOf([{ machine_id: MACHINE, session_id: SES, received_at: NOW, queue: { command: "supervisor", status_version: "1", state: "running", concurrency: 1, running: 0, items: [RELEASE, ...issues.map((n) => item(n, "human_work"))], runs: issues.map(runOf) } }]);
  world.replies["acceptance_tests.list"] = testsReply(tests, rest);
  pushLines(world, [humanLine(0)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1${start.startsWith("?") ? start : ""}`);
  if (start.startsWith("?")) return world;
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 0");
  await expect(page.locator(".nd-queue-band")).toContainText("順番待ち");
  if (start === "talk") return world;
  if (page.viewportSize()!.width < 1024 || !(await panel(page).isVisible())) await page.locator(".nd-queue-open").click();
  await expect(panel(page).locator('[data-part="queue"]')).toBeVisible();
  return world;
}

test("リリース・受け入れテスト・マージ後の確認の順に並び、待っているテストは「マージ後の確認」に理由だけが出て、済むと受け入れテストに移る", async ({ page }) => {
  const world = await open(page, [testOf(1), testOf(2, { for: "release", note: "次のリリースに入ります" })]);
  await expect(rows(page)).toHaveCount(1);
  expect((await cards(page)).slice(0, 3)).toEqual(["release", "acceptance", "verify"]);
  await expect(card(page).locator('[data-part="card-name"]')).toHaveText("受け入れテスト 1");
  await verify(page).locator("summary").first().click();
  const waiting = verify(page).locator('[data-entry="web/#2"]');
  await expect(waiting).toContainText("リリースを待っています ・ 次のリリースに入ります ・ このあと受け入れテスト");
  // 同じ Issue は両方のカードに並ばない
  await expect(verify(page).locator("[data-entry]")).toHaveCount(1);
  // Issue の番号は GitHub を、行は詳細を開く
  await expect(rows(page).getByRole("link")).toHaveText(["#1", /その承認待ちの詳細が開き/]);

  for (const [step, text] of [["delivery", "届くのを待っています"], ["ai_check", "AI が確認しています"]] as const) {
    world.replies["acceptance_tests.list"] = testsReply([testOf(1), testOf(2, { for: step, note: null })]);
    await receive(page);
    await expect(waiting).toContainText(`${text} ・ このあと受け入れテスト`);
    await expect(rows(page)).toHaveCount(1);
  }
  world.replies["acceptance_tests.list"] = testsReply([testOf(1), testOf(2)]);
  await receive(page);
  await expect(rows(page)).toHaveCount(2);
  await expect(verify(page)).toHaveCount(0);
});

test("60 件と残り 30 件でも初めは 5 件で、開くと全部と、行える場所の絞り込みと、残りを読む所が出る。文は切れず、どの幅でもはみ出さない", async ({ page }, info) => {
  await open(page, Array.from({ length: 60 }, (_, i) => testOf(i + 1)), { rest: 30, issues: [1] });
  await expect(rows(page)).toHaveCount(5);
  await expect(card(page).locator('[data-part="card-name"]')).toHaveText("受け入れテスト 90");
  await info.attach("acceptance-card", { body: await page.screenshot(), contentType: "image/png" });
  await card(page).getByRole("button", { name: "ほかの 85 件を表示" }).click();
  await expect(rows(page)).toHaveCount(60);
  await expect(card(page).getByRole("link", { name: "acme/web の Issue で全部を読む" })).toHaveAttribute("href", "https://github.com/acme/web/issues");
  await card(page).getByRole("combobox", { name: "行える場所" }).selectOption("phone");
  await expect(rows(page)).toHaveCount(30);
  expect(await rows(page).locator('[data-part="acceptance-check"]').evaluateAll((all) => all.every((el) => el.scrollWidth <= el.clientWidth && getComputedStyle(el).textOverflow !== "ellipsis"))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await panel(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    expect((await new AxeBuilder({ page }).include('section[data-card="acceptance"]').analyze()).violations.map((v) => v.id), colorScheme).toEqual([]);
  }
});

test("フィーチャートグルが Off の間は、読みに行かず、カードを出さず、「マージ後の確認」は今のまま並ぶ", async ({ page }) => {
  const world = await open(page, [testOf(1), testOf(2, { for: "release", note: null })], { on: false });
  await expect.poll(() => world.calls.filter(({ name }) => name === "feature_flags.get").length).toBeGreaterThan(0);
  await verify(page).locator("summary").first().click();
  await expect(verify(page).locator("[data-entry]")).toHaveCount(2);
  await expect(card(page)).toHaveCount(0);
  await expect(panel(page)).not.toContainText("受け入れテスト");
  expect(world.calls.filter(({ name }) => name === "acceptance_tests.list")).toEqual([]);
});

const DETAIL = "?panel=test&repo=acme%2Fweb&item=t-1";
const detail = (page: Page) => page.locator('[data-part="acceptance-detail"]');
const STEPS = { open: "https://staging.example.com/notices", do: "届いた通知を押す", expect: "その承認待ちの詳細が開く" };

test("会話から 2 回までの操作で詳細が開き、手順書か「手順書なし」が出る。どの幅でもはみ出さない", async ({ page }, info) => {
  await open(page, [{ ...testOf(1), steps: STEPS }, testOf(3), testOf(5, { for: "release", note: null })], { start: "talk" });
  // 進捗が会話の横に見えていれば 1 回、見えていなければ帯を押してからの 2 回
  if (page.viewportSize()!.width < 1024 || !(await panel(page).isVisible())) await page.locator(".nd-queue-open").click();
  // 行の余白を押しても開く（番号のリンクのほかは、行の全体が押せる）
  await rows(page).filter({ hasText: "#1" }).locator('[data-part="acceptance-label"]').click({ force: true });
  await expect(page).toHaveURL(new RegExp(`${DETAIL.replace("?", "\\?")}$`));
  await expect(detail(page).getByRole("heading", { level: 3 })).toContainText("その承認待ちの詳細が開き");
  await expect(detail(page).locator("[data-guide]")).toContainText("届いた通知を押す");
  await expect(detail(page).getByText(STEPS.open)).toBeVisible();
  await expect(detail(page).getByRole("link", { name: "acme/web#1 題 1" })).toHaveAttribute("href", "https://github.com/acme/web/issues/1");
  await info.attach("acceptance-detail", { body: await page.screenshot(), contentType: "image/png" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await detail(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    expect((await new AxeBuilder({ page }).include('[data-part="acceptance-detail"]').analyze()).violations.map((v) => v.id), colorScheme).toEqual([]);
  }

  // 進捗へ戻って次の行を開くと、入れ替わる
  if (page.viewportSize()!.width < 640) await detail(page).getByRole("link", { name: "進捗へ戻る" }).click();
  else if (!(await panel(page).isVisible())) await page.locator('[data-layout-tab="progress"]').click();
  await rows(page).filter({ hasText: "#3" }).locator('[data-part="acceptance-check"]').click();
  await expect(detail(page)).toHaveCount(1);
  await expect(detail(page).locator('[data-guide="none"]')).toContainText("手順書なし");
});

test("URL で直に開いた、待っているテストには、待っているものが出て、始めるボタンが無い", async ({ page }) => {
  const world = await open(page, [testOf(1, { for: "release", note: "次のリリースに入ります" })], { start: DETAIL });
  for (const [step, text] of [["release", "リリースを待っています"], ["delivery", "届くのを待っています"], ["ai_check", "AI が確認しています"]] as const) {
    world.replies["acceptance_tests.list"] = testsReply([testOf(1, { for: step, note: null })]);
    await receive(page);
    await expect(detail(page).locator('[data-part="acceptance-waiting"]')).toContainText(text);
    await expect(detail(page).locator('[data-part="acceptance-state"]')).toHaveText("まだ始められません");
    await expect(detail(page).getByRole("button")).toHaveCount(0);
  }
});

test("フィーチャートグルが Off の間は、詳細の URL を開いても会話だけが出て、一覧を読みに行かない", async ({ page }) => {
  const world = await open(page, [testOf(1)], { on: false, start: DETAIL });
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 0");
  await expect.poll(() => world.calls.filter(({ name }) => name === "feature_flags.get").length).toBeGreaterThan(0);
  await expect(page.locator('[data-layout-tab="test"]')).toHaveCount(0);
  await expect(detail(page)).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("受け入れテスト");
  expect(world.calls.filter(({ name }) => name === "acceptance_tests.list")).toEqual([]);
});
