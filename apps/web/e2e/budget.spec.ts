import { expect, type Locator, type Page, test } from "@playwright/test";
import { ACTION_TASKS, assertActions, countTaskActions } from "./support/action-tasks.ts";
import { BUDGET_SCENES, type BudgetSceneName, SCENE_ANNOTATION } from "./support/budget-scenes.ts";
import { snapshotKinds } from "./support/device-db.ts";
import { humanLine, listOf, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";
import { assertBudget, countActions, type NetworkSetting, recordTiming, throttle } from "./support/measure.ts";
import { CONFIRM_CODE, firstSetupWorld } from "./support/first-setup.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { waitingList } from "./support/panel.ts";

// 手数の目標の 9 場面（web-routes.md の「手数の目標」。#28 の受け入れ条件 22）。BUDGET_SCENES から場面ごとのテストを作り、
// 始まりのページから終わりの表示までの手数とページの数を数えて、上限を超えると落とす。
// 端末の通知と Slack の中の操作は数えず、開くページの URL を始まりに置いて、開く 1 手と 1 ページだけを数える。
// 待ち時間は回線を 4G 相当に絞って測り、記録するだけで合否には使わない。記録の不足は全体の終わり（merge-timings.ts）が落とす。
// 見本の ID は packages/contracts/src/operations/ の見本と同じ

const DUMMY = "http://localhost:4174";
const PROD = "http://localhost:4173";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d002";

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SESSION = `/m/${MACHINE}/c/dev-1-a1b2c3/sessions/organizer-1`;
const CHAT = `${DUMMY}${SESSION}`;
const WORDS = "作り物の指示を送る";
const QUEUE = `${DUMMY}/approvals`;
const APPROVAL_URL = `${DUMMY}/p/${PROJECT_A}/approvals/${APPROVAL}`;
// 「承認待ち・問い合わせ」（R16）をオフラインで出すのに要る写しの種類（apps/web/test/all-pages.test.tsx の PAGES と同じ）
const QUEUE_SNAPSHOTS = ["places", "approvals-list", "notices"];

const DESKTOP = 1280;
const widthOf = (page: Page) => page.viewportSize()!.width;
const main = (page: Page) => page.locator("main");
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });
const queueRow = (page: Page, id: string) => waitingList(page).locator(`[data-row="${id}"]`).getByRole("link");
// 一覧から開いた詳細で答えると、詳細が閉じて、結果がシステムメッセージに出る
const answerMessage = (page: Page) => page.locator('[data-part="toasts"]').getByText("この端末から回答しました");
// 承認の詳細（R6）を直に開いて答えたときの終わり。見本のサーバーは答えた後も同じ一覧を返すので、640 px 未満では閉じずに、その場に答えが出る。
// 本物の一覧で閉じることは、単体テスト（test/settled-details.test.tsx）が確かめる
const answeredDirectly = (page: Page) => answerMessage(page).or(main(page).locator("[data-answered]")).first();

type Run = ReturnType<typeof countActions> & { setting: NetworkSetting; startedAt: number; after?: () => Promise<void> };

// 回線を絞り、時計と数え始める。準備の読み込みは絞らずに済ませてから呼ぶ
async function begin(page: Page, end: Locator, after?: () => Promise<void>): Promise<Run> {
  const setting = await throttle(page);
  const counter = countActions(page, end);
  return { ...counter, setting, startedAt: performance.now(), ...(after === undefined ? {} : { after }) };
}

// 「承認待ち・問い合わせ」（R16）の行を押して、会話の右（640 px 未満では一覧と入れ替わり）に資料を開き、「承認」の 1 手で確定する
async function approveFromQueue(page: Page, run: Run): Promise<Run> {
  await run.tap(queueRow(page, APPROVAL));
  await run.tap(button(page, "承認"));
  return run;
}

async function openQueue(page: Page): Promise<void> {
  await page.goto(QUEUE);
  await expect(queueRow(page, APPROVAL)).toBeVisible();
}

const FLOWS: Record<BudgetSceneName, (page: Page) => Promise<Run>> = {
  "S15 会話で指示する": async (page) => {
    // 見本のデータは送った文を一覧に足さないので、本番の配信物と作り物のサーバーで、送った文が出るまでを数える
    const world = newWorld();
    const input = { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303", question_id: null, answers: [WORDS], state: "pending", created_at: "2026-01-02T00:00:00.000Z" };
    world.replies["local_inputs.create"] = { ok: true, item: { input_id: input.input_id } };
    Object.defineProperty(world.replies, "local_inputs.list", { enumerable: true, get: () => listOf(world.calls.some((c) => c.name === "local_inputs.create") ? [input] : []) });
    pushLines(world, [humanLine(1)]);
    await stubNetwork(page, { loginReady: true, finishLogin: true });
    await serveLocal(page, world);
    await signIn(page, `${PROD}${urlOf()}`);
    await expect(main(page).locator(".nd-chat-flow")).toContainText("発言 1");
    await main(page).locator(".nd-composer textarea").fill(WORDS);
    const run = await begin(page, main(page).locator(".nd-chat-flow li").filter({ has: page.locator('[data-part="sent-state"]'), hasText: WORDS }));
    await run.tap(page.getByRole("button", { name: "送る" }));
    return run;
  },
  // セッションの一覧の「新しいセッション」→「開始」の 2 手で準備のページが出る。準備のページへは確定の結果として自分で移るので、ページに数えない
  "S1 始める": async (page) => {
    const world = newWorld();
    const created = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
    const [team, project] = ["team_01935b4e-7c2a-7d10-8f3e-00000000a001", "prj_01935b4e-7c2a-7d10-8f3e-00000000a101"];
    const at = "2026-01-02T23:59:00.000Z";
    const container = { machine_id: MACHINE, session_id: created, project_id: project, repository: "acme/web", branch: null, name: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, state: "preparing", step: "image", problem: null, unsaved: null, created_at: at, updated_at: at };
    world.replies["teams.list"] = listOf([{ team_id: team, name: "acme", my_role: "owner" }]);
    world.replies["projects.list"] = listOf([{ project_id: project, team_id: team, name: "acme-web", shared_document_repository: null }]);
    world.replies["repositories.list"] = listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a201", project_id: project, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]);
    // 必須の NDF の認証（GitHub と Claude）がそろったマシンだけを始める先に選べる
    const ready = (kind: string) => ({ kind, name: kind === "claude" ? "main" : null, state: "ready", usage_percent: null, resets_at: null });
    world.replies["ndf_auths.get"] = { ok: true, item: { machine_id: MACHINE, statuses: ["github", "claude"].map(ready), reported_at: at, running_sessions: 0, unused: [], logins: [] } };
    world.replies["session_containers.create"] = { ok: true, item: { session_id: created, state: "preparing" } };
    Object.defineProperty(world.replies, "session_containers.list", { enumerable: true, get: () => listOf(world.calls.some((c) => c.name === "session_containers.create") ? [container] : []) });
    await stubNetwork(page, { loginReady: true, finishLogin: true });
    await serveLocal(page, world);
    await signIn(page, `${PROD}/`);
    const open = page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" });
    await expect(open).toBeEnabled();
    const run = await begin(page, page.getByRole("heading", { name: "セッションを準備しています" }));
    await run.tap(open);
    // PC の認証を読み終えて PC が選ばれるまでは、「開始」を押しても何も始めない。読み終えたのを見てから押す（new-session.spec.ts と同じ）
    const dialog = page.getByRole("dialog", { name: "新しいセッション" });
    await expect(dialog.getByLabel("PC")).toHaveValue(MACHINE);
    await run.tap(dialog.getByRole("button", { name: "開始" }));
    return run;
  },
  // Web アプリを開くと、最後に開いたセッションの会話と、「承認待ち・問い合わせ」の入口の件数が読める
  "S2 いま": async (page) => {
    await page.goto(CHAT);
    await expect.poll(() => snapshotKinds(page)).toContain("last-conversation");
    const run = await begin(page, page.locator('[data-nav="waiting"]:visible [data-count]'), async () => {
      await expect(page).toHaveURL(CHAT);
      await expect(main(page).locator(".nd-chat-flow > li").first()).toBeVisible();
    });
    await run.open(`${DUMMY}/`);
    return run;
  },
  "S3 承認": async (page) => {
    await openQueue(page);
    return approveFromQueue(page, await begin(page, answerMessage(page)));
  },
  // 見本の承認は設計の承認なので、承認しない答えのボタンは「変更要求」になる。押す手数は「却下」と同じ（#2697）
  "S3 却下": async (page) => {
    await openQueue(page);
    const run = await begin(page, answerMessage(page));
    await run.tap(queueRow(page, APPROVAL));
    await run.tap(button(page, "変更要求"));
    await main(page).getByLabel("直す所", { exact: true }).fill("作り物の直す所");
    await run.tap(button(page, "変更要求を確定する"));
    return run;
  },
  // 通知を押す 1 手で承認の詳細を開き、会話を通らない
  "S5 通知から承認": async (page) => {
    const run = await begin(page, answeredDirectly(page));
    await run.open(APPROVAL_URL, { external: true });
    await run.tap(button(page, "承認"));
    return run;
  },
  // Slack はプロジェクトを指す URL を運ばないので、「承認待ち・問い合わせ」を開いてから行を押す
  "S5 Slack から承認": async (page) => {
    const run = await begin(page, answerMessage(page));
    await run.open(QUEUE, { external: true });
    return approveFromQueue(page, run);
  },
  // つながっているうちに受け取った写しから、オフラインで「承認待ち・問い合わせ」と承認資料を読む
  "S6 移動中に読む": async (page) => {
    await openQueue(page);
    await expect.poll(() => snapshotKinds(page)).toEqual(expect.arrayContaining(QUEUE_SNAPSHOTS));
    await page.goto(APPROVAL_URL);
    await expect(main(page).locator("[data-material]")).toBeVisible();
    await expect.poll(() => snapshotKinds(page)).toContain("approval");
    const run = await begin(page, main(page).locator("[data-material]"));
    await run.open(`${QUEUE}?connection=offline`);
    await expect(waitingList(page).locator('[data-row]').first()).toBeVisible();
    await run.tap(queueRow(page, APPROVAL));
    return run;
  },
  // 本番の配信物で、利用者プールの認可を差し替えて通す。サインイン済みでサインインのページ（R1）を開き、
  // 「Google でサインイン」の 1 手と IdP の画面の後に、最初のページ（R2）が開く
  サインインから: async (page) => {
    await stubNetwork(page, { loginReady: true, finishLogin: true });
    await signIn(page, `${PROD}/signin`);
    await expect(page.getByRole("heading", { level: 1, name: "セッション" })).toBeVisible();
    await page.goto(`${PROD}/signin`);
    const signin = page.locator('[data-state="signin"]').getByRole("button", { name: "Google でサインイン" });
    await expect(signin).toBeVisible();
    const run = await begin(page, page.getByRole("heading", { level: 1, name: "セッション" }), async () => {
      await expect(page).toHaveURL(`${PROD}/`);
    });
    await run.tap(signin);
    return run;
  },
};

for (const scene of BUDGET_SCENES) {
  const title = `${scene.name} は手数 ${scene.budget.actions}・ページ ${scene.budget.pages} 以内で終わる`;
  test(title, { annotation: { type: SCENE_ANNOTATION, description: scene.name } }, async ({ page }, info) => {
    // 回線を絞ると配信物の読み込みが遅くなる
    test.setTimeout(120_000);
    const run = await FLOWS[scene.name](page);
    const count = await run.result();
    const ms = performance.now() - run.startedAt;
    await run.after?.();
    assertBudget(scene.name, count, scene.budget);
    await recordTiming(scene.name, ms, run.setting, info);
  });
}

test("終わりの表示が出る前に数を返さず、利用者の操作でもう 1 ページ開くと 2 ページに数える", async ({ page }) => {
  test.skip(widthOf(page) !== DESKTOP, "数え方は幅で変わらない");
  await openQueue(page);
  // ベルは URL を変えずにサイドバーへ一覧を出すので、その行から開く材料を終わりにする。承認待ちの詳細はほかのルートへ移っても閉じるまで残るので、URL が指す中身（読み飛ばしの行き先の #main）の中で見る
  const end = page.locator("#main").locator("[data-material]");
  const counter = countActions(page, end);
  await counter.tap(page.locator(".nd-logo"));
  await expect(page).not.toHaveURL(QUEUE);
  // URL が先に変わり、一覧の描画が少しの間残ることがある。残ったまま result を呼ぶとすぐに戻るので、一覧が消えるのを待つ
  await expect(end).toHaveCount(0);
  // 会話には終わりの表示が無いので、次のページを開くまで result は戻らない
  let settled = false;
  const result = counter.result().then((count) => {
    settled = true;
    return count;
  });
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  expect(settled).toBe(false);
  await counter.tap(page.locator('[data-nav="waiting"]:visible'));
  await counter.tap(page.locator(`.nd-side-approvals [data-row="${APPROVAL}"]`).getByRole("link"));
  expect(await result).toEqual({ actions: 3, pages: 2 });
});

// NDF の認証で、GitHub と Claude の許可のページを開くボタンの名前。文言はほかの製品のページを指す
const OPEN_GITHUB = "コードをコピーして許可の画面を開く";
const OPEN_CLAUDE = "許可の画面を開く";

// 使う人の主な流れ。サインインから、セットアップの 1 つのページで最後まで進め、アクション（fewer-actions.md の「数え方」）を数える。上の 9 場面とは数え方が違う。
// NDF の認証だけは続けて許可（R14）へ移り、そろうとセットアップへ戻る。外の手（GitHub・ターミナル・許可のページ）は数えない。
// 幅で道筋が変わらないので desktop だけで打つ。ほかの作業の数は、単体テスト（apps/web/test/action-tasks.test.tsx）が見る
const FIRST_SESSION = ACTION_TASKS.find(({ name }) => name.startsWith("F1 "))!;
test(`${FIRST_SESSION.name} はアクション ${FIRST_SESSION.actions} で終わる`, async ({ page }) => {
  test.skip(widthOf(page) !== DESKTOP, "幅で変わらない");
  const user = countTaskActions();
  test.setTimeout(120_000);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = await firstSetupWorld(page);
  // 始まりの選択を出しても、選ばずに進めるので、数は変わらない（first-guide.md の「始まりの選択」）
  world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "first_guide", on: true }] } };
  await serveLocal(page, world);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`${PROD}/`);
  const step = (id: string) => main(page).locator(`[data-setup-step="${id}"]`);
  // 1. サインイン
  await user.press(page.locator('[data-state="signin"]').getByRole("button", { name: /Google/ }));
  await expect(main(page).locator("[data-start]")).toHaveCount(2);
  // 2. チームの名前が入った欄の「作成」
  await user.press(step("team").getByRole("button", { name: "作成", exact: true }));
  // 3. GitHub App のインストール。戻るとセットアップへ戻り、接続まで済む
  await user.press(step("github").getByRole("button", { name: "GitHub App インストール" }));
  await expect(step("github")).toHaveAttribute("data-step-state", "done", { timeout: 15_000 });
  await expect(page).toHaveURL(`${PROD}/setup`);
  // 4. PC で打つコマンドの「コピー」。5・6. 確認コードを待つ・インストールを待つ
  await user.press(step("machine").getByRole("button", { name: "コマンドをコピー" }));
  world.machineSide("found");
  await user.waitBack(step("machine").locator('[data-part="confirm-code"]').filter({ hasText: CONFIRM_CODE }));
  world.machineSide("installed");
  const toAuth = step("auth").getByRole("link", { name: "認証を設定する" });
  await toAuth.waitFor({ state: "visible", timeout: 15_000 });
  await user.waitBack(toAuth);
  // 7. NDF の認証へ。ここから 13 までは NDF の認証の続けて許可（M2）である。移ると押さずに 1 件目が始まる
  await user.press(toAuth);
  const wizard = main(page).locator('[data-part="auth-setup-wizard"]');
  // 8. GitHub はコードを写して許可のページを開く 1 つのボタン。決まった行き先なので、外のリンクの確認は出ない
  const github = wizard.getByRole("button", { name: OPEN_GITHUB });
  await expect(github).toBeVisible({ timeout: 10_000 });
  await user.press(github);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // 9・10. GitHub で許可して戻ると、Claude は入っている名前で始まる。その許可のページを開く
  world.approveGithub();
  const claude = wizard.getByRole("button", { name: OPEN_CLAUDE, exact: true });
  await user.waitBack(claude);
  await user.press(claude);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // 11. Claude で許可し、認証コードを持って戻る
  const code = wizard.getByLabel("認証コード");
  await user.waitBack(code);
  // 12・13. 認証コードを入れて「登録」。そろうとセットアップへ戻る
  await user.fill(code, "example-auth-code");
  await user.press(wizard.getByRole("button", { name: "登録", exact: true }));
  // 14. 名前・メインのリポジトリ・使う PC を見せた「プロジェクトを作成してセッションを開始」
  const plan = step("session").locator('[data-part="first-session-plan"]');
  await expect(plan).toContainText("acme/web", { timeout: 15_000 });
  await expect(plan).toContainText("acme-pc");
  await user.press(step("session").getByRole("button", { name: "プロジェクトを作成してセッションを開始" }));
  await expect(page.getByRole("heading", { name: "セッションを準備しています" })).toBeVisible({ timeout: 10_000 });
  expect(world.calls.filter((c) => c.name === "projects.create").map((c) => c.item)).toEqual([expect.objectContaining({ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "web", primary_repository: "acme/web" })]);
  assertActions(FIRST_SESSION.name, user.count(), FIRST_SESSION.actions);
});
