import { expect, type Locator, type Page, test } from "@playwright/test";
import { ACTION_TASKS, type ActionCounter, type ActionTaskName, assertActions, countTaskActions } from "./support/action-tasks.ts";
import { BUDGET_SCENES, type BudgetSceneName, SCENE_ANNOTATION } from "./support/budget-scenes.ts";
import { resetDevice } from "./support/combos.ts";
import { snapshotKinds } from "./support/device-db.ts";
import { humanLine, type LocalWorld, listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { assertBudget, countActions, type NetworkSetting, recordTiming, throttle } from "./support/measure.ts";
import { CONFIRM_CODE, firstSetupWorld } from "./support/first-setup.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { changesOf, MACHINE as NDF_MACHINE, PROJECT as NDF_PROJECT, SES as NDF_SESSION, serveNdfSettings, TURNS } from "./support/ndf-settings-world.ts";
import { SECRETS_PROJECT, secretsWorld, TALK_PATH, talkOfProject } from "./support/secrets-world.ts";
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
// 「承認待ち・問い合わせ」（R16）をオフラインで出すのに要る写しの種類（matrix.spec.ts の SNAPSHOTS と同じ）
const QUEUE_SNAPSHOTS = ["places", "approvals-list", "notices"];

const main = (page: Page) => page.locator("main");
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });
const queueRow = (page: Page, id: string) => waitingList(page).locator(`[data-row="${id}"]`).getByRole("link");
// 一覧で答えると、回答済みの知らせが出る（640 px 以上では答えた行に留まり、640 px 未満では次の行へ進む）。承認の詳細（R6）では、その場に答えが出る
const answered = (page: Page) => main(page).locator('[data-answered], [data-part="answered-notice"]').first();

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
    return approveFromQueue(page, await begin(page, answered(page)));
  },
  // 見本の承認は設計の承認なので、承認しない答えのボタンは「変更要求」になる。押す手数は「却下」と同じ（#2697）
  "S3 却下": async (page) => {
    await openQueue(page);
    const run = await begin(page, answered(page));
    await run.tap(queueRow(page, APPROVAL));
    await run.tap(button(page, "変更要求"));
    await main(page).getByLabel("直す所", { exact: true }).fill("作り物の直す所");
    await run.tap(button(page, "変更要求を確定する"));
    return run;
  },
  // 通知を押す 1 手で承認の詳細を開き、会話を通らない
  "S5 通知から承認": async (page) => {
    const run = await begin(page, answered(page));
    await run.open(APPROVAL_URL, { external: true });
    await run.tap(button(page, "承認"));
    return run;
  },
  // Slack はプロジェクトを指す URL を運ばないので、「承認待ち・問い合わせ」を開いてから行を押す
  "S5 Slack から承認": async (page) => {
    const run = await begin(page, answered(page));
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

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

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
  await openQueue(page);
  // 640 px 以上のベルは URL を変えずにサイドバーへ一覧を出すので、その行から開く材料を終わりにする。640 px 未満は、ベルで開く一覧のページを終わりにする。
  // 640 px 以上では、承認待ちの詳細はほかのルートへ移っても閉じるまで残るので、URL が指す中身（読み飛ばしの行き先の #main）の中で見る
  const paned = page.viewportSize()!.width >= 640;
  const end = page.locator("#main").locator(paned ? "[data-material]" : '[data-section="others"]');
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
  if (paned) await counter.tap(page.locator(`.nd-side-approvals [data-row="${APPROVAL}"]`).getByRole("link"));
  expect(await result).toEqual({ actions: paned ? 3 : 2, pages: 2 });
});

// ---- 主な作業のアクションの数（fewer-actions.md の「アクション」）。上の 9 場面とは数え方が違う ----

async function openDummy(page: Page): Promise<void> {
  await page.goto(DUMMY);
  await expect(main(page).getByRole("heading", { level: 1 }).first()).toBeVisible();
  await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
}

const settingsItem = (page: Page, id: string) => main(page).locator(`[data-item="${id}"]`);

// 停止と再開（S5・S6）は、本番の配信物と作り物のサーバーで、フロントから始めたセッションの会話を開く。行の状態は、送った指示に合わせて変わる
const CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const RESUME_SECRET = "sec_01935b4e-7c2a-7d10-8f3e-00000000f401";

async function openSessionTalk(page: Page, state: (world: LocalWorld) => string): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "web" }, place_state: "running", session_id: "claude-1" }) });
  const [team, project] = ["team_01935b4e-7c2a-7d10-8f3e-00000000a001", "prj_01935b4e-7c2a-7d10-8f3e-00000000a101"];
  world.replies["teams.list"] = listOf([{ team_id: team, name: "acme", my_role: "owner" }]);
  world.replies["projects.list"] = listOf([{ project_id: project, team_id: team, name: "acme-web", shared_document_repository: null }]);
  world.replies["session_queues.list"] = listOf([]);
  world.replies["issue_candidates.list"] = listOf([]);
  const row = (now: string) => ({ machine_id: MACHINE, session_id: CONTAINER, project_id: project, repository: "acme/web", branch: null, state: now, step: now === "resuming" ? "claude" : null, problem: null, unsaved: null, name: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: "2026-01-02T23:00:00.000Z", updated_at: `2026-01-02T23:${now === "stopped" ? "30" : "10"}:00.000Z` });
  Object.defineProperty(world.replies, "session_containers.list", { enumerable: true, get: () => listOf([row(state(world))]) });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `${PROD}/m/${MACHINE}/c/${CONTAINER}/sessions/claude-1`);
  await expect(page.locator(".nd-local-head")).toBeVisible({ timeout: 10_000 });
  return world;
}

const called = (world: LocalWorld, name: string) => world.calls.some((c) => c.name === name);

// 会話を読んでいる所から新しいセッションを始める（S1）。会話のセッションのほかに、始めたセッションが準備中で一覧に加わる
const STARTED = "ses_01935b4e-7c2a-7d10-8f3e-00000000e411";

async function openTalkToStart(page: Page): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "web" }, place_state: "running", session_id: "claude-1" }) });
  const [team, project] = ["team_01935b4e-7c2a-7d10-8f3e-00000000a001", "prj_01935b4e-7c2a-7d10-8f3e-00000000a101"];
  const at = "2026-01-02T23:10:00.000Z";
  world.replies["teams.list"] = listOf([{ team_id: team, name: "acme", my_role: "owner" }]);
  world.replies["projects.list"] = listOf([{ project_id: project, team_id: team, name: "acme-web", shared_document_repository: null }]);
  world.replies["repositories.list"] = listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a201", project_id: project, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]);
  world.replies["session_queues.list"] = listOf([]);
  world.replies["issue_candidates.list"] = listOf([]);
  // 必須の NDF の認証（GitHub と Claude）がそろったマシンだけを始める先に選べる
  const ready = (kind: string) => ({ kind, name: kind === "claude" ? "main" : null, state: "ready", usage_percent: null, resets_at: null });
  world.replies["ndf_auths.get"] = { ok: true, item: { machine_id: MACHINE, statuses: ["github", "claude"].map(ready), reported_at: at, running_sessions: 1, unused: [], logins: [] } };
  world.replies["session_containers.create"] = { ok: true, item: { session_id: STARTED, state: "preparing" } };
  const row = (id: string, state: string) => ({ machine_id: MACHINE, session_id: id, project_id: project, repository: "acme/web", branch: null, state, step: state === "preparing" ? "image" : null, problem: null, unsaved: null, name: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: at, updated_at: at });
  Object.defineProperty(world.replies, "session_containers.list", { enumerable: true, get: () => listOf([row(CONTAINER, "running"), ...(called(world, "session_containers.create") ? [row(STARTED, "preparing")] : [])]) });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `${PROD}/m/${MACHINE}/c/${CONTAINER}/sessions/claude-1`);
  await expect(page.locator(".nd-local-head")).toBeVisible({ timeout: 10_000 });
  return world;
}

// シークレットの作業（A1〜A3・A8・A9）は、本番の配信物と作り物のサーバーで、チームとプロジェクトが 1 つずつの持ち主として、ホームから始める。
// registered なら、自分のシークレットを 1 件、projects へ渡すように登録してある
const SECRET_NAME = "ACME_API_KEY";
const SECRET_VALUE = "example-secret-value";

async function openWithSecrets(page: Page, registered = false, projects: readonly string[] = [SECRETS_PROJECT], world = secretsWorld(), path = "/"): Promise<LocalWorld> {
  // 移管の受け入れ待ちが無いので、アカウントのメニューの「プロジェクト」は 1 件だけのプロジェクトの設定を開く
  world.replies["project_transfers.list"] = listOf([]);
  if (registered) world.calls.push({ name: "secrets.create", item: { holder: "user", name: SECRET_NAME, kind: "env", delivery: "always", value: SECRET_VALUE, project_ids: projects } });
  // チームとプロジェクトの設定が読むもの（teams.get・projects.get など）は、同じ ID の見本で答える
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  await signIn(page, `${PROD}${path}`);
  await expect(page.locator(".nd-account:visible")).toBeVisible({ timeout: 10_000 });
  return world;
}

// プロジェクトの作業（T4〜T8）は、そのプロジェクトのセッションの会話を開いている所から、見出しのプロジェクトの名前で設定を開いて始める
async function openProjectFromTalk(page: Page, user: ActionCounter): Promise<LocalWorld> {
  const world = talkOfProject(SECRETS_PROJECT);
  await openWithSecrets(page, false, [], world, TALK_PATH);
  await user.press(page.locator('.nd-local-head [data-part="project"]'));
  await expect(page).toHaveURL(`${PROD}/p/${SECRETS_PROJECT}/settings`);
  return world;
}

// アカウントのメニューから、シークレットの項目を開いた形の設定へ直に移る
async function openMySecrets(page: Page, user: ActionCounter): Promise<Locator> {
  const account = page.locator(".nd-account:visible");
  await user.press(account.getByRole("button").first());
  await user.press(account.getByRole("link", { name: "シークレット", exact: true }));
  return settingsItem(page, "secrets").locator('[data-part="secrets"]');
}

// アカウントのメニューの「通知」から、通知の項目を開いた設定へ直に移る
async function openMyNotifications(page: Page, user: ActionCounter): Promise<Locator> {
  await openDummy(page);
  const account = page.locator(".nd-account:visible");
  await user.press(account.getByRole("button").first());
  await user.press(account.getByRole("link", { name: "通知", exact: true }));
  return settingsItem(page, "notifications").locator('[data-part="notification-targets"]');
}

const sentItems = (world: LocalWorld, name: string) => world.calls.filter((c) => c.name === name).map((c) => c.item);

// NDF の認証の許可（M2）は、本番の配信物と作り物のサーバーで、登録を終えたページから始める。認証の状態は、押した操作に合わせて変わる
const LOGIN = "aul_01935b4e-7c2a-7d10-8f3e-00000000e801";
const CLAUDE_LOGIN = "aul_01935b4e-7c2a-7d10-8f3e-00000000e802";
const GITHUB_SITE = "https://github.com/login/device";
const CLAUDE_SITE = "https://claude.ai/oauth/authorize?code=true&state=example";
// NDF の認証で、GitHub と Claude の許可のページを開くボタンの名前（M2 と F1）。文言はほかの製品のページを指す
const OPEN_GITHUB = "コードをコピーして許可の画面を開く";
const OPEN_CLAUDE = "許可の画面を開く";

// 押して開いた外のページの URL を、タブを開かずに記録する
async function recordOpened(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const opened: string[] = [];
    Object.assign(window, { ndOpened: opened });
    window.open = (url?: string | URL) => (opened.push(String(url)), null);
  });
  return () => page.evaluate(() => (window as unknown as { ndOpened: string[] }).ndOpened);
}

// nd ランタイムが出す、ログイン 1 回だけの P-256 の公開鍵（raw を base64url にしたもの）。フロントはこれで認証コードを暗号化する
async function machinePublicKey(): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return Buffer.from(raw).toString("base64url");
}

async function openRegistered(page: Page): Promise<{ world: LocalWorld; approveGithub: () => void }> {
  const world = newWorld();
  const key = await machinePublicKey();
  const at = new Date().toISOString();
  const status = (kind: string, name: string | null = null) => ({ kind, name, state: "ready", usage_percent: null, resets_at: null });
  const login = (over: Record<string, unknown>) => ({ login_id: LOGIN, kind: "github", name: null, removal: false, state: "waiting", url: GITHUB_SITE, user_code: "ABCD-1234", public_key: null, problem: null, phase: null, build_steps: null, image_started_at: null, phase_reported_at: null, created_at: at, expires_at: "2099-01-03T00:10:00.000Z", ...over });
  const done = { state: "succeeded", url: null, user_code: null, public_key: null };
  let githubApproved = false;
  const count = (name: string) => world.calls.filter((c) => c.name === name).length;
  world.replies["teams.list"] = listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner" }]);
  world.replies["projects.list"] = listOf([]);
  world.replies["machine_downloads.list"] = listOf([{ url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" }]);
  world.replies["machine_registrations.create"] = { ok: true, item: { machine_id: MACHINE, code: "example-registration-code-1", confirm_code: "123456", commands: { macos: "nd-runtime setup --code example-registration-code-1", linux: "nd-runtime setup --code example-registration-code-1" }, expires_at: "2099-01-03T00:10:00.000Z" } };
  world.replies["machine_registrations.get"] = { ok: true, item: { machine_id: MACHINE, step: "ready", name: "acme-pc", os: "linux", update: false, attempts_left: 3, containers: "ready", runtime_outdated: false, expires_at: "2099-01-03T00:10:00.000Z" } };
  Object.defineProperty(world.replies, "ndf_auth_logins.create", { enumerable: true, get: () => ({ ok: true, item: { login_id: count("ndf_auth_logins.create") <= 1 ? LOGIN : CLAUDE_LOGIN, state: "requested" } }) });
  world.replies["ndf_auth_logins.code"] = { ok: true, item: { login_id: CLAUDE_LOGIN, state: "sent" } };
  // 始めたログインと、相手のサービスで許可したかに合わせて、PC が知らせる状態を変える
  Object.defineProperty(world.replies, "ndf_auths.get", {
    enumerable: true,
    get: () => {
      const auths = (statuses: unknown[], logins: unknown[]) => ({ ok: true, item: { machine_id: MACHINE, statuses, reported_at: at, running_sessions: 0, unused: [], logins } });
      const github = githubApproved ? login(done) : login({});
      if (count("ndf_auth_logins.create") === 0) return auths([], []);
      if (count("ndf_auth_logins.create") === 1) return auths(githubApproved ? [status("github")] : [], [github]);
      const claude = login({ login_id: CLAUDE_LOGIN, kind: "claude", name: "main", url: CLAUDE_SITE, user_code: null, public_key: key });
      if (count("ndf_auth_logins.code") === 0) return auths([status("github")], [claude, github]);
      return auths([status("github"), status("claude", "main")], [{ ...claude, ...done }, github]);
    },
  });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `${PROD}/me/machines/new`);
  return { world, approveGithub: () => void (githubApproved = true) };
}

// 使用するチームと登録の解除（M3・M5）は、見本のデータの「所有PC」で行う
async function openMachineItem(page: Page, user: ActionCounter, id: string): Promise<Locator> {
  await openDummy(page);
  const account = page.locator(".nd-account:visible");
  await user.press(account.getByRole("button").first());
  await user.press(account.getByRole("link", { name: "所有PC", exact: true }));
  const item = settingsItem(page, id);
  await user.press(item.locator("> button"));
  return item;
}

// ndf 設定の作業（N1〜N3）は、本番の配信物と作り物のサーバーで、ホームからアカウントのメニューの「ndf設定」を開き、キーの一部で検索する。
// 1 件に絞れると、その行が開いて値の欄が出る
async function searchNdfSetting(page: Page, user: ActionCounter, scope?: string): Promise<Locator> {
  const account = page.locator(".nd-account:visible");
  await expect(account).toBeVisible({ timeout: 10_000 });
  await user.press(account.getByRole("button").first());
  await user.press(account.getByRole("link", { name: "ndf設定", exact: true }));
  if (scope !== undefined) {
    const chosen = main(page).getByRole("group", { name: "スコープ" }).getByRole("button", { name: scope, exact: true });
    await user.press(chosen);
    // 人と同じく、スコープが切り替わったのを見てから検索する。切り替わる前の欄へ打つと、入れた語が切り替えで消える
    await expect(chosen).toHaveAttribute("aria-pressed", "true");
  }
  await user.fill(main(page).getByLabel("設定を検索"), "fix_turns");
  const edit = main(page).locator(`[data-ndf-key="${TURNS}"] [data-part="ndf-edit"]`);
  await expect(edit).toBeVisible();
  return edit;
}

const sentNdfChanges = (world: LocalWorld) => world.calls.filter((c) => c.name === "ndf_setting_changes.create").map((c) => c.item);

// どの作業も、会話か一覧を開いている所から始め、終わりの表示まで進める
const TASK_FLOWS: Record<ActionTaskName, (page: Page, user: ActionCounter) => Promise<void>> = {
  // 「次へ」で続けて許可が始まり、GitHub はコードを写して開く 1 つのボタン、Claude は入っている名前 main で始まる。決まった行き先なので、外のリンクの確認は出ない
  "M2 登録した PC の NDF の認証（GitHub と Claude 1 件）を許可する": async (page, user) => {
    const opened = await recordOpened(page);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const { world, approveGithub } = await openRegistered(page);
    const next = main(page).getByRole("link", { name: "次へ: NDF の認証を設定" });
    await expect(next).toBeVisible({ timeout: 10_000 });
    await user.press(next);
    const setup = main(page).locator('[data-part="auth-setup-wizard"]');
    const github = setup.getByRole("button", { name: OPEN_GITHUB });
    await expect(github).toBeVisible({ timeout: 10_000 });
    await user.press(github);
    expect(await opened()).toEqual([GITHUB_SITE]);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("ABCD-1234");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // 相手のサービスで許可して戻る
    approveGithub();
    const claude = setup.getByRole("button", { name: OPEN_CLAUDE, exact: true });
    await user.waitBack(claude);
    expect(world.calls.filter((c) => c.name === "ndf_auth_logins.create").map((c) => c.item)).toMatchObject([
      { machine_id: MACHINE, kind: "github" },
      { machine_id: MACHINE, kind: "claude", name: "main" },
    ]);
    await user.press(claude);
    expect(await opened()).toEqual([GITHUB_SITE, CLAUDE_SITE]);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // Claude で許可し、認証コードを持って戻る
    const code = setup.getByLabel("認証コード");
    await user.waitBack(code);
    await user.fill(code, "example-auth-code");
    await user.press(setup.getByRole("button", { name: "登録", exact: true }));
    await expect(main(page).locator('[data-part="auth-setup"]')).toContainText("の認証がそろいました", { timeout: 10_000 });
  },
  // チェックを外すと確認を出さずに「終わるまで続ける」でオフにする
  "M3 使用するチームを 1 つオフにする": async (page, user) => {
    const item = await openMachineItem(page, user, "teams");
    const box = item.getByRole("checkbox", { name: "acme-lab" });
    await expect(box).toBeChecked();
    await user.press(box);
    await expect(item).toContainText("使用するチームを保存しました");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  },
  // 要対応があれば、アカウントのメニューの一番上の 1 件から、直す項目へ直に移る
  "M4 nd ランタイムを更新する（自動の更新がオフ）": async (page, user) => {
    const world = newWorld();
    world.machine = { ...world.machine, runtime_outdated: true, runtime_update: { available_version: "0.2.0", supported: true, auto: false, state: null } };
    world.replies["teams.list"] = listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner" }]);
    world.replies["projects.list"] = listOf([]);
    world.replies["session_containers.list"] = listOf([]);
    world.replies["session_queues.list"] = listOf([]);
    world.replies["machine_runtime.update"] = { ok: true, item: { machine_id: MACHINE, version: "0.2.0" } };
    await stubNetwork(page, { loginReady: true, finishLogin: true });
    await serveLocal(page, world);
    await signIn(page, `${PROD}/`);
    const account = page.locator(".nd-account:visible");
    await expect(account).toBeVisible({ timeout: 10_000 });
    await user.press(account.getByRole("button").first());
    await user.press(account.locator('[data-account="attention"]').getByRole("link", { name: "PC の動作環境に対応が必要です" }));
    await user.press(settingsItem(page, "environment").locator('[data-part="runtime-update"]').getByRole("button", { name: "更新" }));
    await expect.poll(() => called(world, "machine_runtime.update")).toBe(true);
  },
  // 理由の種類は「使わなくなった」を選んでおく。会話が読めなくなり戻せないので、確認は残す
  "M5 PC の登録を解除する": async (page, user) => {
    const item = await openMachineItem(page, user, "removal");
    await user.press(item.getByRole("button", { name: "登録を解除", exact: true }));
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("combobox").first()).toHaveValue("no_longer_used");
    await user.press(dialog.getByRole("button", { name: "登録を解除", exact: true }));
    await expect(dialog).toHaveCount(0);
  },
  // 登録を押すと、ツールの検索と一覧が先に出る。ツールは選ばず、渡すプロジェクトは候補が 1 つなので選んである
  "A1 自分のシークレットを 1 件登録する": async (page, user) => {
    const world = await openWithSecrets(page);
    const secrets = await openMySecrets(page, user);
    await user.press(secrets.getByRole("button", { name: "シークレットを登録" }));
    // 一覧に無いものは、検索に入れた語が名前になる
    await user.fill(secrets.getByLabel("ツールを検索"), SECRET_NAME);
    await user.fill(secrets.getByLabel("何のキーか"), "見本の用途");
    await user.fill(secrets.getByLabel("値", { exact: true }), SECRET_VALUE);
    await user.press(secrets.getByRole("button", { name: "登録", exact: true }));
    await expect(secrets.locator(`[data-secret="${SECRET_NAME}"]`)).toBeVisible();
    expect(sentItems(world, "secrets.create")).toEqual([expect.objectContaining({ holder: "user", name: SECRET_NAME, project_ids: [SECRETS_PROJECT] })]);
  },
  // 用途は初めから入っている
  "A9 自分のシークレットをツールから 1 件登録する": async (page, user) => {
    const world = await openWithSecrets(page);
    const secrets = await openMySecrets(page, user);
    await user.press(secrets.getByRole("button", { name: "シークレットを登録" }));
    await user.press(secrets.locator('[data-tool="openai"]'));
    await user.fill(secrets.getByLabel("API キー", { exact: true }), SECRET_VALUE);
    await user.press(secrets.getByRole("button", { name: "登録", exact: true }));
    await expect(secrets.locator('[data-secret="OPENAI_API_KEY"]')).toBeVisible();
    expect(sentItems(world, "secrets.create")).toEqual([expect.objectContaining({ name: "OPENAI_API_KEY", tool: "openai", description: "OpenAI API のモデルの呼び出し" })]);
  },
  // 行の「値を入れ替える」で、詳細と値の欄が一度に開く
  "A2 自分のシークレットの値を変える": async (page, user) => {
    const world = await openWithSecrets(page, true);
    const secrets = await openMySecrets(page, user);
    await user.press(secrets.getByRole("button", { name: `${SECRET_NAME} の値を入れ替える` }));
    await user.fill(secrets.getByLabel("新しい値"), SECRET_VALUE);
    await user.press(secrets.getByRole("button", { name: "入れ替える", exact: true }));
    await expect(secrets.getByText("値を入れ替えました")).toBeVisible();
    expect(sentItems(world, "secrets.update")).toEqual([{ holder: "user", secret_id: expect.any(String), value: SECRET_VALUE, version: 1 }]);
  },
  // 行を押してチェックを変えるだけで保存する
  "A8 自分のシークレットを渡すプロジェクトを足す": async (page, user) => {
    const world = await openWithSecrets(page, true, []);
    const secrets = await openMySecrets(page, user);
    await user.press(secrets.locator(`[data-secret="${SECRET_NAME}"] [data-open]`));
    await user.press(secrets.getByRole("checkbox", { name: "acme-web" }));
    await expect(secrets.getByText("acme-web へ渡すようにしました")).toBeVisible();
    expect(sentItems(world, "secrets.update")).toEqual([{ holder: "user", secret_id: expect.any(String), project_ids: [SECRETS_PROJECT], version: 1 }]);
  },
  // 値は二度と表示できず戻せないので、削除の確認は残す。削除は詳細の終わりにある
  "A3 自分のシークレットを削除する": async (page, user) => {
    const world = await openWithSecrets(page, true);
    const secrets = await openMySecrets(page, user);
    await user.press(secrets.locator(`[data-secret="${SECRET_NAME}"] [data-open]`));
    await user.press(secrets.getByRole("button", { name: "削除", exact: true }));
    const dialog = page.getByRole("dialog");
    await user.press(dialog.getByRole("button", { name: "削除", exact: true }));
    await expect(secrets.locator(`[data-secret="${SECRET_NAME}"]`)).toHaveCount(0);
    expect(sentItems(world, "secrets.delete")).toHaveLength(1);
  },
  // アカウントのメニューの「通知」から直に開く。URL を写すのは Slack の側でしか発行できないので残る
  "A4 Slack の通知先を追加する": async (page, user) => {
    const section = await openMyNotifications(page, user);
    // 見本の通知先は 2 つある
    await expect(section.locator("[data-target]")).toHaveCount(2);
    await user.press(section.getByRole("button", { name: "Slack を追加", exact: true }));
    const dialog = page.getByRole("dialog");
    await user.fill(dialog.getByLabel("Slack の Incoming Webhook の URL"), ["https://hooks.slack.com", "services", "TACME", "BACME", "acme".repeat(5)].join("/"));
    await user.press(dialog.getByRole("button", { name: "追加", exact: true }));
    await expect(section.locator("[data-target]")).toHaveCount(3);
  },
  // 戻せるので確認を出さない。だれに読まれうるかは、切り替えの説明にいつも書く
  "A5 通知に詳しい内容を出す": async (page, user) => {
    const section = await openMyNotifications(page, user);
    const show = section.getByRole("button", { name: "詳しい内容を表示する", exact: true }).first();
    await expect(show).toHaveAccessibleDescription(/Slack のプレビューを見た人/);
    await user.press(show);
    await expect(section).toContainText("次の通知から、詳しい内容を表示します");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  },
  // 新しくつなぐときは確認を出さない。IdP から戻ると、つないだアカウントの名前と「連携を解除」が出る（IdP の中の手は数えない）
  "A7 サインイン方法をもう 1 つつなぐ": async (page, user) => {
    await page.goto(`${DUMMY}/?scenario=empty`);
    await expect(main(page).getByRole("heading", { level: 1 }).first()).toBeVisible();
    const account = page.locator(".nd-account:visible");
    await user.press(account.getByRole("button").first());
    await user.press(account.getByRole("link", { name: "設定" }).first());
    const item = settingsItem(page, "logins");
    await user.press(item.locator("> button"));
    await user.press(item.getByRole("button", { name: "GitHub と連携する", exact: true }));
    const link = main(page).locator('[data-part="link"]');
    await expect(link.locator('[data-part="link-note"]')).toContainText("GitHub の ops@example.com と連携しました");
    await expect(link.getByRole("button", { name: "連携を解除", exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  },
  // 招く欄は項目の中にあり、「招待してリンクをコピー」の 1 回で招いてリンクを写す。写したリンクは nd-factory の外で相手へ送る（数えない）
  "T1 チームに人を招待する": async (page, user) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await openDummy(page);
    const account = page.locator(".nd-account:visible");
    await user.press(account.getByRole("button").first());
    await user.press(account.locator('[data-account="team"]'));
    const item = settingsItem(page, "members");
    await user.press(item.locator("> button"));
    const invite = item.locator('[data-part="invite"]');
    await user.fill(invite.getByLabel("メールアドレス", { exact: true }), "invited-1@example.com");
    await user.press(invite.getByRole("button", { name: "招待してリンクをコピー", exact: true }));
    await expect(main(page).locator('[data-part="note"]:visible')).toHaveText("招待しました。リンクをコピーしたので、相手に送ってください");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("?invitation=inv_");
  },
  // GitHub のページ（外の手。数えない）で「選んだリポジトリだけ」を許して戻ると、選ぶ欄を出さずにそのまま接続する
  "T2 チームを GitHub と接続する（GitHub で選んだリポジトリだけを許す）": async (page, user) => {
    const world = await openWithSecrets(page);
    const flow = "01935b4e-7c2a-7d10-8f3e-00000000a401";
    world.replies["github_installations.start"] = { ok: true, item: { state: flow, install_url: `https://github.com/apps/acme-nd-factory/installations/new?state=${flow}`, authorize_url: `https://github.com/login/oauth/authorize?state=${flow}` } };
    const repositories = ["acme/web", "acme/docs"].map((name, k) => ({ repository_id: 2001 + k, name, linked: false, elsewhere: false, uses: [] }));
    world.replies["github_installations.verify"] = { ok: true, item: { state: flow, installations: [{ installation_id: 1001, account: "acme", linked: false, selection: "selected", repositories }] } };
    world.replies["github_installations.link"] = { ok: true, item: { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", installation_id: 1001 } };
    await page.route("https://github.com/apps/**", (route) =>
      route.fulfill({ status: 302, headers: { location: `${PROD}/github/return?code=acme-code&installation_id=1001&setup_action=install&state=${flow}` } }),
    );
    const account = page.locator(".nd-account:visible");
    await user.press(account.getByRole("button").first());
    await user.press(account.locator('[data-account="team"]'));
    const item = settingsItem(page, "github");
    await user.press(item.locator("> button"));
    await user.press(item.getByRole("button", { name: "GitHub App インストール", exact: true }));
    await expect(settingsItem(page, "github").locator('[data-part="github-note"]')).toHaveText("GitHub App に接続しました", { timeout: 10_000 });
    expect(sentItems(world, "github_installations.link")).toEqual([expect.objectContaining({ installation_id: 1001, repository_ids: [2001, 2002] })]);
  },
  // メインのリポジトリを先に選ぶと、その名前が名前の欄に入っている
  "T3 プロジェクトを作成する": async (page, user) => {
    await openDummy(page);
    await user.press(page.locator("header").getByRole("button", { name: /すべてのチーム|全チーム/ }).first());
    await user.press(page.locator('a[href*="new=1"]:visible').first());
    const item = main(page).locator('[data-settings="projects"]');
    await user.press(item.getByRole("radio", { name: "メイン" }).nth(2));
    await expect(item.getByLabel("名前", { exact: true })).toHaveValue("docs");
    await user.press(item.getByRole("button", { name: "作成", exact: true }));
    await expect(main(page).locator('[data-item="danger"]')).toBeVisible();
  },
  // 登録の欄は A1 と同じ
  "T5 プロジェクトのシークレットを 1 件登録する": async (page, user) => {
    const world = await openProjectFromTalk(page, user);
    const secrets = main(page).locator('[data-section="secrets"] [data-part="secrets"]');
    // 行のボタンが、項目と登録の欄をまとめて開く
    await user.press(main(page).locator('[data-item="secrets"] [data-part="quick"] button'));
    await user.fill(secrets.getByLabel("ツールを検索"), SECRET_NAME);
    await user.fill(secrets.getByLabel("何のキーか"), "見本の用途");
    await user.fill(secrets.getByLabel("値", { exact: true }), SECRET_VALUE);
    await user.press(secrets.getByRole("button", { name: "登録", exact: true }));
    await expect(secrets.locator(`[data-secret="${SECRET_NAME}"]`)).toBeVisible();
    expect(sentItems(world, "secrets.create")).toEqual([expect.objectContaining({ holder: "project", project_id: SECRETS_PROJECT, name: SECRET_NAME })]);
  },
  // 選んだら足し、「追加」は押さない
  "T4 プロジェクトにリポジトリを追加する": async (page, user) => {
    const world = await openProjectFromTalk(page, user);
    world.replies["repositories.add"] = { ok: true, item: { repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a110", project_id: SECRETS_PROJECT } };
    const add = main(page).locator('[data-item="repositories"] [data-part="add"]');
    await user.press(main(page).getByRole("button", { name: "リポジトリを追加", exact: true }));
    await user.press(add.getByRole("option", { name: "acme/docs", exact: true }));
    await expect(main(page).locator("[data-save-result]").getByRole("status")).toHaveText("acme/docs: リポジトリを追加しました");
    expect(sentItems(world, "repositories.add")).toEqual([expect.objectContaining({ project_id: SECRETS_PROJECT, github_repo: "acme/docs" })]);
  },
  // まだ設定していないので、準備の手順は開いている。ロールの ARN は AWS のコンソールから写す（数えない）
  "T6 プロジェクトに AWS の連携を設定する": async (page, user) => {
    const world = await openProjectFromTalk(page, user);
    world.replies["cloud_federations.update"] = { ok: true, item: { project_id: SECRETS_PROJECT, version: 2 } };
    await user.press(main(page).locator('[data-item="cloud-federation"] .nd-settings-head'));
    const aws = main(page).locator('[data-section="cloud-federation"] [data-cloud="aws"]');
    await expect(aws.locator('[data-part="cloud-guide"]')).toBeVisible();
    await user.fill(aws.getByLabel("ロールの ARN"), "arn:aws:iam::123456789012:role/acme-deploy");
    await user.press(aws.getByRole("button", { name: "保存", exact: true }));
    await expect.poll(() => sentItems(world, "cloud_federations.update")).toEqual([expect.objectContaining({ project_id: SECRETS_PROJECT, cloud: "aws", role_arn: "arn:aws:iam::123456789012:role/acme-deploy" })]);
  },
  // 候補を選んでもすぐ保存せず、読める人の数を見てから決める
  "T7 プロジェクトの共有文書の置き場を決める": async (page, user) => {
    const world = await openProjectFromTalk(page, user);
    world.replies["shared_document_places.update"] = { ok: true, item: { project_id: SECRETS_PROJECT, version: 2 } };
    const item = main(page).locator('[data-item="shared-documents"]');
    await user.press(item.locator('[data-part="quick"] button'));
    const place = item.locator('[data-part="below"]').getByRole("radio").and(page.locator(":enabled")).first();
    await user.press(place);
    await user.press(item.getByRole("button", { name: "このリポジトリを使用", exact: true }));
    await expect.poll(() => sentItems(world, "shared_document_places.update")).toEqual([expect.objectContaining({ project_id: SECRETS_PROJECT })]);
  },
  // 用途は初めから入っている
  "T8 プロジェクトのシークレットをツールから 1 件登録する": async (page, user) => {
    const world = await openProjectFromTalk(page, user);
    const item = main(page).locator('[data-item="secrets"]');
    await user.press(item.locator('[data-part="quick"] button'));
    await user.press(item.locator('[data-tool="openai"]'));
    await user.fill(item.getByLabel("API キー", { exact: true }), SECRET_VALUE);
    await user.press(item.getByRole("button", { name: "登録", exact: true }).last());
    await expect(item.locator('[data-secret="OPENAI_API_KEY"]')).toBeVisible();
    expect(sentItems(world, "secrets.create")).toEqual([expect.objectContaining({ holder: "project", project_id: SECRETS_PROJECT, name: "OPENAI_API_KEY", tool: "openai" })]);
  },
  "N1 ndf 設定の値を自分のすべての PC で変える（ユーザー）": async (page, user) => {
    const world = await serveNdfSettings(page);
    await signIn(page, `${PROD}/`);
    const edit = await searchNdfSetting(page, user);
    await user.fill(edit.getByLabel("値（回）"), "4");
    await user.press(edit.getByRole("button", { name: "保存", exact: true }));
    await expect(edit).toContainText("変更を保存しました");
    expect(sentNdfChanges(world)).toMatchObject([{ machine_id: NDF_MACHINE, scope: "user", key: TURNS, value: "4", expected: "3" }]);
  },
  // 値の横の「Pull Request を作成」で、変更に加える手を挟まずに 1 回で出す
  "N2 ndf 設定の値をリポジトリで変える（Pull Request）": async (page, user) => {
    const world = await serveNdfSettings(page);
    await signIn(page, `${PROD}/`);
    const edit = await searchNdfSetting(page, user, "リポジトリ");
    await user.fill(edit.getByLabel("値（回）"), "8");
    await user.press(edit.getByRole("button", { name: "Pull Request を作成", exact: true }));
    await expect(edit).toContainText("PC が Pull Request を作成します");
    expect(sentItems(world, "ndf_setting_pulls.create")).toMatchObject([{ project_id: NDF_PROJECT, machine_id: NDF_MACHINE, place: NDF_SESSION, changes: [{ key: TURNS, value: "8", expected: "5" }] }]);
  },
  // 削除は戻せるので確認を出さない。次に効く値はボタンの横に書いてある
  "N3 ndf 設定のユーザーの値を削除する": async (page, user) => {
    const world = await serveNdfSettings(page);
    await signIn(page, `${PROD}/`);
    const edit = await searchNdfSetting(page, user);
    await expect(edit.locator('[data-part="ndf-remove-note"]')).toBeVisible();
    world.replies["ndf_setting_changes.get"] = changesOf([], { user_values: [] });
    await user.press(edit.getByRole("button", { name: "値を削除", exact: true }));
    await expect(edit).toContainText("値の削除を保存しました");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(sentNdfChanges(world)).toMatchObject([{ scope: "user", key: TURNS, value: null, expected: "3" }]);
  },
  // サインインから、セットアップの 1 つのページで最後まで進める（fewer-actions.md の「セットアップ」）。
  // NDF の認証だけは続けて許可（R14）へ移り、そろうとセットアップへ戻る。外の手（GitHub・ターミナル・許可のページ）は数えない
  "F1 サインインから最初のセッションを始めるまで（1 人目のオーナー・リポジトリ 1 つ・GitHub と Claude 1 件）": async (page, user) => {
    test.setTimeout(120_000);
    await stubNetwork(page, { loginReady: true, finishLogin: true });
    const world = await firstSetupWorld(page);
    await serveLocal(page, world);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(`${PROD}/`);
    const step = (id: string) => main(page).locator(`[data-setup-step="${id}"]`);
    // 1. サインイン
    await user.press(page.locator('[data-state="signin"]').getByRole("button", { name: /Google/ }));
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
  },
  // スマートフォンの幅では、会話の下端の帯の「新しいセッション」から、一覧へ移らずに始める。横に並べる幅では、左の列の「新しいセッション」から始める
  "S1 新しいセッションを始める": async (page, user) => {
    const world = await openTalkToStart(page);
    const phone = (page.viewportSize()?.width ?? 0) < 640;
    const open = phone ? page.locator('[data-nav="new-session"]') : page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" });
    await expect(open).toBeVisible();
    await user.press(open);
    // PC の認証を読み終えて PC が選ばれるまでは、「開始」を押しても何も始めない。読み終えたのを見てから押す（new-session.spec.ts と同じ）
    const dialog = page.getByRole("dialog", { name: "新しいセッション" });
    await expect(dialog.getByLabel("PC")).toHaveValue(MACHINE);
    await user.press(dialog.getByRole("button", { name: "開始" }));
    await expect(page.getByRole("heading", { name: "セッションを準備しています" })).toBeVisible();
    expect(called(world, "session_containers.create")).toBe(true);
  },
  // 渡せる候補が 1 件なら選んである。渡すと取り戻せないので、名前を見せて「渡す」を押す手は残す
  "S4 動いているセッションにシークレットを渡す（候補 1 件）": async (page, user) => {
    const world = await openSessionTalk(page, () => "running");
    world.replies["session_secrets.list"] = listOf([{ secret_id: RESUME_SECRET, holder: "team", name: "ACME_REGISTRY_TOKEN", kind: "env", delivery: "ask", has_value: true }]);
    world.replies["session_secrets.give"] = { ok: true, item: { session_id: CONTAINER, state: "running" } };
    const head = page.locator(".nd-local-head");
    await user.press(head.getByRole("button", { name: "操作" }));
    await user.press(head.getByRole("button", { name: "シークレットを渡す" }));
    const dialog = page.getByRole("dialog", { name: "シークレットを渡しますか" });
    await expect(dialog.getByLabel("ACME_REGISTRY_TOKEN")).toBeChecked();
    await user.press(dialog.getByRole("button", { name: "渡す", exact: true }));
    await expect(head.locator('[role="status"]').filter({ hasText: "このセッションに渡すシークレットに追加しました" })).toBeVisible();
    expect(world.calls.filter((c) => c.name === "session_secrets.give").map((c) => c.item)).toEqual([{ machine_id: MACHINE, session_id: CONTAINER, secret_ids: [RESUME_SECRET] }]);
  },
  // 停止は再開すれば続けられるので確認を出さず、止まると「再開」が出る（スマートフォンの幅では入力欄の場所に出る）
  "S5 セッションを停止する": async (page, user) => {
    const world = await openSessionTalk(page, (at) => (called(at, "session_containers.stop") ? "stopped" : "running"));
    world.replies["session_containers.stop"] = { ok: true, item: { session_id: CONTAINER, state: "stopping" } };
    const head = page.locator(".nd-local-head");
    await user.press(head.getByRole("button", { name: "操作" }));
    await user.press(head.getByRole("button", { name: "停止", exact: true }));
    await expect(page.locator('[data-control="resume"]:visible')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole("dialog")).toHaveCount(0);
  },
  // 選ぶもの（開始時に選んだ回だけ渡すもの）が無ければ、渡すものを見せるダイアログを出さずに再開する
  "S6 停止中のセッションを再開する（いつも渡すシークレットだけ）": async (page, user) => {
    const world = await openSessionTalk(page, (at) => (called(at, "session_containers.resume") ? "resuming" : "stopped"));
    world.replies["session_containers.resume"] = { ok: true, item: { session_id: CONTAINER, state: "resuming" } };
    world.replies["session_secrets.list"] = listOf([{ secret_id: RESUME_SECRET, holder: "team", name: "ACME_REGISTRY_TOKEN", kind: "env", delivery: "always", has_value: true }]);
    const resume = page.locator('[data-control="resume"]:visible');
    await expect(resume).toBeEnabled({ timeout: 10_000 });
    await user.press(resume);
    await expect(page.getByRole("heading", { name: "セッションを準備しています" })).toBeVisible();
    expect(world.calls.filter((c) => c.name === "session_containers.resume").map((c) => c.item)).toEqual([{ machine_id: MACHINE, session_id: CONTAINER, secret_ids: [RESUME_SECRET] }]);
  },
};

for (const task of ACTION_TASKS) {
  test(`${task.name} はアクション ${task.actions} で終わる`, async ({ page }) => {
    const user = countTaskActions();
    await TASK_FLOWS[task.name](page, user);
    assertActions(task.name, user.count(), task.actions);
  });
}

test("アクションは、押す・選ぶ・入れる・待って戻るを 1 つずつ数え、決めた数より増えても減っても落ちる", async ({ page }) => {
  await page.setContent('<button>次へ</button><select><option value="a">甲</option><option value="b">乙</option></select><input>');
  const user = countTaskActions();
  await user.press(page.locator("button"));
  await user.select(page.locator("select"), "b");
  await user.fill(page.locator("input"), "作り物の名前");
  await user.waitBack(page.locator("button"));
  expect(user.count()).toBe(4);
  expect(() => assertActions("作り物の作業", user.count(), 4)).not.toThrow();
  expect(() => assertActions("作り物の作業", user.count(), 3)).toThrow("増えた");
  expect(() => assertActions("作り物の作業", user.count(), 5)).toThrow("減った");
});
