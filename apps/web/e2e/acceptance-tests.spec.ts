import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, receive, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 進捗のパネルの「受け入れテスト」のカード（#2522）と、そこから開く詳細（#2718）と操作（#2746。docs/nd-factory/human-checks.md の「テストで確かめること」）。
// 並びの細かい決まり・英語・端末に残した一覧は単体テスト（test/acceptance-tests.test.tsx・test/acceptance-detail.test.tsx・test/acceptance-actions.test.tsx）が確かめる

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
  started: null as Record<string, unknown> | null,
  delivery: null as { state: string; failure: null } | null,
  approval_id: null as string | null,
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
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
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
const DETAIL_2 = "?panel=test&repo=acme%2Fweb&item=t-2";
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
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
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

const STARTED = (substituted: boolean) => ({
  started: { start_id: "01935b4e-7c2a-7d10-8f3e-000000002520", kind: "test", machine_id: MACHINE, session_id: SES, required: { place: "phone", os: null, note: null }, actual: { device: "pc", os: "macos", browser: "Chrome" }, substituted, same_chrome: false, input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e501", requested_at: NOW },
  delivery: { state: "delivered", failure: null },
});
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d092";
/** 人の番の検証依頼。word を渡すと、答えた後の形にする */
const askOf = (word: "as_expected" | "different" | null = null) => ({
  approval_id: APPROVAL, gate: "verify", project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a012", organizer_id: null, organizer_title: null, issues: ["acme/web#2"], title: "題 2", estimate: "約 5 分",
  state: word === null ? "waiting" : "answered", waiting_since: NOW, version: 1, place: { machine_id: MACHINE, container_id: SES, repository: "acme/web" }, answerable: false, delivery: word === null ? null : "delivered", delivery_reason: null, delivery_text: null,
  can_answer: word === null, cannot_answer_reason: word === null ? null : "not_waiting", material_digest: "3f9a1c7e".repeat(8),
  material: {
    summary: null, design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [],
    verify: { question_id: "fedcba9876543210fedcba9876543210", title: "題 2", target: { ref: "#2", title: "題 2", version: "0.1.0" }, purpose: "済むと #2 を閉じられる", why_you: "実機が要る", cost: "約 5 分", preparation: "無し", steps: [STEPS], rollback: "無し", asked_at: NOW, acceptance_test_id: "t-2", has_condition: true },
  },
  pull_request: null, pull_titles: [], issue_request: null, relay: null, triage_reason: null,
  answer: word === null ? null : { word, reason: word === "different" ? "一覧が開いた" : null, step: word === "different" ? 1 : null, option: null, answered_at: NOW, answered_by_name: "サンプル", developer_mode: null },
});

test("手順書と「テスト開始」が出て、合わない環境では聞かれ、代えて始められる。どの幅でもはみ出さない", async ({ page }, info) => {
  // どの幅の組でも、要る環境（特定の OS の実機）に合わない Linux のブラウザーで押す
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" });
    Object.defineProperty(navigator, "userAgentData", { value: undefined });
  });
  const need = { ...testOf(2), steps: STEPS, environment: { place: "os_device", os: "windows", note: null } } as unknown as Listed;
  const world = await open(page, [need], { start: DETAIL_2 });
  world.replies["acceptance_tests.start"] = () => {
    const now = { ...need, ...STARTED(true) };
    world.replies["acceptance_tests.list"] = testsReply([now]);
    return { ok: true, item: { started: now.started, delivery: now.delivery } };
  };
  await expect(detail(page).locator("[data-guide]")).toContainText("届いた通知を押す");
  await detail(page).getByRole("button", { name: "テスト開始" }).click();
  await expect(detail(page).locator('[data-part="acceptance-environment-ask"]')).toContainText("「特定の OS の実機：Windows」で行う想定です。今の環境は Linux の Chrome です。");
  expect(world.calls.filter(({ name }) => name === "acceptance_tests.start")).toEqual([]);
  await info.attach("acceptance-ask", { body: await page.screenshot(), contentType: "image/png" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await detail(page).getByRole("button", { name: "この環境で代えて始める" }).click();
  await expect(detail(page)).toContainText("AI が進めています");
  expect(world.calls.filter(({ name }) => name === "acceptance_tests.start").map(({ item }) => item["substituted"])).toEqual([true]);
});

for (const [word, press, result] of [["as_expected", "OK", "OK を #2 に反映しました"], ["different", "だめ", "不具合を起票し、#2 に関連付けました"]] as const) {
  test(`人の番に「${press}」と答えると、一覧から消えて「${result}」と出て、次のテストへ進める`, async ({ page }, info) => {
    const world = await open(page, [{ ...testOf(2), ...STARTED(false), approval_id: APPROVAL }, testOf(4)], { start: DETAIL_2 });
    world.replies["approvals.get"] = { ok: true, item: askOf() };
    world.replies["approvals.answer"] = () => {
      world.replies["approvals.get"] = { ok: true, item: askOf(word) };
      return { ok: true, item: { approval_id: APPROVAL } };
    };
    await receive(page);
    await expect(detail(page)).toContainText("あなたの番です");
    await info.attach("acceptance-turn", { body: await page.screenshot(), contentType: "image/png" });
    expect(await smallTargets(page)).toEqual([]);
    expect((await new AxeBuilder({ page }).include('[data-part="acceptance-detail"]').analyze()).violations.map((v) => v.id)).toEqual([]);
    // スマートフォンの幅では、手順が長くても、答えのボタンが下端に見えている
    if (page.viewportSize()!.width < 640) await expect(detail(page).getByRole("button", { name: press, exact: true })).toBeInViewport({ ratio: 1 });
    await detail(page).getByRole("button", { name: press, exact: true }).click();
    if (word === "different") {
      await detail(page).getByRole("textbox").fill("一覧が開いた");
      await detail(page).getByRole("button", { name: "だめと回答する" }).click();
    }
    await expect(detail(page)).toContainText("回答を #2 に反映しています");
    expect(world.calls.filter(({ name }) => name === "approvals.answer").map(({ item }) => item["answer"])).toEqual([word]);
    // NDF が Issue に反映すると、行が一覧から外れる
    world.replies["acceptance_tests.list"] = testsReply([testOf(4)]);
    await receive(page);
    await expect(detail(page)).toContainText(result);
    await info.attach("acceptance-result", { body: await page.screenshot(), contentType: "image/png" });
    await detail(page).getByRole("link", { name: "次のテストへ" }).click();
    await expect(detail(page).getByRole("button", { name: "テスト開始" })).toBeVisible();
    if (page.viewportSize()!.width < 640) await detail(page).getByRole("link", { name: "進捗へ戻る" }).click();
    else if (!(await panel(page).isVisible())) await page.locator('[data-layout-tab="progress"]').click();
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText("#4");
  });
}

test("フィーチャートグルが Off の間は、詳細の URL を開いても会話だけが出て、一覧を読みに行かない", async ({ page }) => {
  const world = await open(page, [testOf(1)], { on: false, start: DETAIL });
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 0");
  await expect.poll(() => world.calls.filter(({ name }) => name === "feature_flags.get").length).toBeGreaterThan(0);
  await expect(page.locator('[data-layout-tab="test"]')).toHaveCount(0);
  await expect(detail(page)).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("受け入れテスト");
  expect(world.calls.filter(({ name }) => name === "acceptance_tests.list")).toEqual([]);
});
