import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, receive, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 受け入れテスト（#2522・#2718・#2746。docs/nd-factory/human-checks.md の「テストで確かめること」）を、一覧から開いて答え、次へ進む主な流れ。
// カードの並び・「マージ後の確認」との分け方・詳細に出すもの・環境の問い・ほかの答え・フィーチャートグルは、単体テスト
// （test/acceptance-tests.test.tsx・test/acceptance-detail.test.tsx・test/acceptance-actions.test.tsx）が確かめる

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d092";
const NOW = new Date().toISOString();
const STEP = { open: "https://staging.example.com/notices", do: "届いた通知を押す", expect: "その承認待ちの詳細が開く" };

const testOf = (issue: number, over: Record<string, unknown> = {}) => ({
  test_id: `t-${issue}`, issue, title: `題 ${issue}`, url: `https://github.com/acme/web/issues/${issue}`,
  check: `スマートフォンで通知を押すと、その承認待ちの詳細が開き、前に見ていた一覧へ戻れること（${issue}）`,
  environment: { place: "phone", os: null, note: null }, steps: null, document: null, waiting: null, truncated: [], started: null, delivery: null, approval_id: null, ...over,
});
const testsReply = (tests: ReturnType<typeof testOf>[]) => listOf([{ machine_id: MACHINE, session_id: SES, github: "acme/web", read_at: NOW, total: tests.length, url: "https://github.com/acme/web/issues", rest: 0, tests }]);
/** 人の番のテスト */
const TURN = testOf(2, {
  started: { start_id: "01935b4e-7c2a-7d10-8f3e-000000002520", kind: "test", machine_id: MACHINE, session_id: SES, required: { place: "phone", os: null, note: null }, actual: { device: "phone", os: "android", browser: "Chrome" }, substituted: false, same_chrome: false, input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e501", requested_at: NOW },
  delivery: { state: "delivered", failure: null },
  approval_id: APPROVAL,
});
const REST = Array.from({ length: 59 }, (_, i) => testOf(i + 3));
/** TURN の検証依頼。answered なら、「OK」と答えた後の形にする */
const askOf = (answered: boolean) => ({
  approval_id: APPROVAL, gate: "verify", project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a012", organizer_id: null, organizer_title: null, issues: ["acme/web#2"], title: "題 2", estimate: "約 5 分",
  state: answered ? "answered" : "waiting", waiting_since: NOW, version: 1, place: { machine_id: MACHINE, container_id: SES, repository: "acme/web" }, answerable: false, delivery: answered ? "delivered" : null, delivery_reason: null, delivery_text: null,
  can_answer: !answered, cannot_answer_reason: answered ? "not_waiting" : null, material_digest: "3f9a1c7e".repeat(8),
  material: {
    summary: null, design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [],
    verify: { question_id: "fedcba9876543210fedcba9876543210", title: "題 2", target: { ref: "#2", title: "題 2", version: "0.1.0" }, purpose: "済むと #2 を閉じられる", why_you: "実機が要る", cost: "約 5 分", preparation: "無し", steps: [STEP], rollback: "無し", asked_at: NOW, acceptance_test_id: "t-2", has_condition: true },
  },
  pull_request: null, pull_titles: [], issue_request: null, relay: null, triage_reason: null,
  answer: answered ? { word: "as_expected", reason: null, step: null, option: null, answered_at: NOW, answered_by_name: "サンプル", developer_mode: null } : null,
});

test("60 件の一覧から人の番のテストを開いて「OK」と答え、次のテストへ進める。文は切れず、答えのボタンは見えたままで、はみ出さない", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "ページが入れ替わる、いちばん狭い幅だけで見る");
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", state: { kind: "waiting", at: NOW } }) });
  const queue = { command: "supervisor", status_version: "1", state: "running", concurrency: 1, running: 0, items: [], runs: [] };
  world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "acceptance_tests", on: true }] } };
  world.replies["session_queues.list"] = listOf([{ machine_id: MACHINE, session_id: SES, received_at: NOW, queue }]);
  world.replies["acceptance_tests.list"] = testsReply([TURN, ...REST]);
  world.replies["approvals.get"] = { ok: true, item: askOf(false) };
  world.replies["approvals.answer"] = () => {
    world.replies["approvals.get"] = { ok: true, item: askOf(true) };
    return { ok: true, item: { approval_id: APPROVAL } };
  };
  pushLines(world, [humanLine(0)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  // 会話から、帯と行の 2 回で詳細が開く
  await page.locator(".nd-queue-open").click();

  const card = page.getByRole("complementary", { name: "進捗" }).locator('section[data-card="acceptance"]');
  const rows = card.locator("[data-test]");
  const detail = page.locator('[data-part="acceptance-detail"]');
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  const violations = async (part: string) => (await new AxeBuilder({ page }).include(part).analyze()).violations.map((v) => v.id);

  await expect(rows).toHaveCount(5);
  expect(await violations('section[data-card="acceptance"]')).toEqual([]);
  await card.getByRole("button", { name: "ほかの 55 件を表示" }).click();
  await expect(rows).toHaveCount(60);
  expect(await rows.locator('[data-part="acceptance-check"]').evaluateAll((all) => all.every((el) => el.scrollWidth <= el.clientWidth && getComputedStyle(el).textOverflow !== "ellipsis"))).toBe(true);
  expect(await fits()).toBe(true);
  expect(await smallTargets(page)).toEqual([]);

  // 行の余白を押しても開く（番号のリンクのほかは、行の全体が押せる）
  await rows.first().locator('[data-part="acceptance-label"]').click({ force: true });
  await expect(detail).toContainText("あなたの番です");
  const ok = detail.getByRole("button", { name: "OK", exact: true });
  await expect(ok).toBeInViewport({ ratio: 1 });
  expect(await fits()).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await violations('[data-part="acceptance-detail"]')).toEqual([]);

  await ok.click();
  await expect(detail).toContainText("回答を #2 に反映しています");
  // NDF が Issue に反映すると、行が一覧から外れる
  world.replies["acceptance_tests.list"] = testsReply(REST);
  await receive(page);
  await expect(detail).toContainText("OK を #2 に反映しました");
  await detail.getByRole("link", { name: "次のテストへ" }).click();
  await expect(detail.getByRole("button", { name: "テスト開始" })).toBeVisible();
  await detail.getByRole("link", { name: "進捗へ戻る" }).click();
  await expect(rows.first()).toContainText("#3");
});
