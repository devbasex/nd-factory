import { expect, type Locator, type Page, test } from "@playwright/test";
import { ACTION_TASKS, type ActionCounter, type ActionTaskName, assertActions, countTaskActions } from "./support/action-tasks.ts";
import { BUDGET_SCENES, type BudgetSceneName, SCENE_ANNOTATION } from "./support/budget-scenes.ts";
import { resetDevice } from "./support/combos.ts";
import { snapshotKinds } from "./support/device-db.ts";
import { humanLine, type LocalWorld, listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { assertBudget, countActions, type NetworkSetting, recordTiming, throttle } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { SECRETS_PROJECT, secretsWorld } from "./support/secrets-world.ts";

// 手数の目標の 9 場面（web-routes.md の「手数の目標」。#28 の受け入れ条件 22）。BUDGET_SCENES から場面ごとのテストを作り、
// 始まりの画面から終わりの表示までの手数とページの数を数えて、上限を超えると落とす。
// 端末の通知と Slack の中の操作は数えず、開く画面の URL を始まりに置いて、開く 1 手と 1 ページだけを数える。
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
const queueRow = (page: Page, id: string) => main(page).locator(`[data-row="${id}"]`).getByRole("link");
// 一覧で答えると、次の行へ進んで回答済みの知らせが出る。承認の詳細（R6）では、その場に答えが出る
const answered = (page: Page) => main(page).locator('[data-answered], [data-part="answered-notice"]').first();

type Run = ReturnType<typeof countActions> & { setting: NetworkSetting; startedAt: number; after?: () => Promise<void> };

// 回線を絞り、時計と数え始める。準備の読み込みは絞らずに済ませてから呼ぶ
async function begin(page: Page, end: Locator, after?: () => Promise<void>): Promise<Run> {
  const setting = await throttle(page);
  const counter = countActions(page, end);
  return { ...counter, setting, startedAt: performance.now(), ...(after === undefined ? {} : { after }) };
}

// 「承認待ち・問い合わせ」（R16）の行を押して、同じ画面の右（狭い幅では入れ替わり）に資料を開き、「承認」の 1 手で確定する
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
  // セッションの一覧の「新しいセッション」→「開始」の 2 手で準備の画面が出る。準備の画面へは確定の結果として自分で移るので、ページに数えない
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
  "S3 却下": async (page) => {
    await openQueue(page);
    const run = await begin(page, answered(page));
    await run.tap(queueRow(page, APPROVAL));
    await run.tap(button(page, "却下"));
    await main(page).getByLabel("理由", { exact: true }).fill("作り物の却下の理由");
    await run.tap(button(page, "却下を確定する"));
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
    await expect(main(page).locator('[data-row]').first()).toBeVisible();
    await run.tap(queueRow(page, APPROVAL));
    return run;
  },
  // 本番の配信物で、利用者プールの認可を差し替えて通す。サインイン済みでサインインの画面（R1）を開き、
  // 「Google でサインイン」の 1 手と IdP の画面の後に、最初の画面（R2）が開く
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
  const end = main(page).locator('[data-section="others"]');
  const counter = countActions(page, end);
  await counter.tap(page.locator(".nd-logo"));
  await expect(page).not.toHaveURL(QUEUE);
  // URL が先に変わり、一覧の描画が少しの間残ることがある。残ったまま result を呼ぶとすぐに戻るので、一覧が消えるのを待つ
  await expect(end).toHaveCount(0);
  // 会話にはほかの人の答えを待つものの節が無いので、一覧へ戻るまで result は戻らない
  let settled = false;
  const result = counter.result().then((count) => {
    settled = true;
    return count;
  });
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  expect(settled).toBe(false);
  // 「承認待ち・問い合わせ」へは、入口を押して移る
  await counter.tap(page.locator('[data-nav="waiting"]:visible'));
  expect(await result).toEqual({ actions: 2, pages: 2 });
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

// シークレットの作業（A1〜A3・T5）は、本番の配信物と作り物のサーバーで、チームとプロジェクトが 1 つずつの持ち主として、ホームから始める。
// registered なら、自分のシークレットを 1 件登録してある
const SECRET_NAME = "ACME_API_KEY";
const SECRET_VALUE = "example-secret-value";

async function openWithSecrets(page: Page, registered = false): Promise<LocalWorld> {
  const world = secretsWorld();
  if (registered) world.calls.push({ name: "secrets.create", item: { holder: "user", name: SECRET_NAME, kind: "env", delivery: "always", value: SECRET_VALUE, project_ids: [SECRETS_PROJECT] } });
  // チームとプロジェクトの設定が読むもの（teams.get・projects.get など）は、同じ ID の見本で答える
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  await signIn(page, `${PROD}/`);
  await expect(page.locator(".nd-account:visible")).toBeVisible({ timeout: 10_000 });
  return world;
}

// アカウント欄から、シークレットの項目を開いた形の設定へ直に移る
async function openMySecrets(page: Page, user: ActionCounter): Promise<Locator> {
  const account = page.locator(".nd-account:visible");
  await user.press(account.getByRole("button").first());
  await user.press(account.getByRole("link", { name: "シークレット", exact: true }));
  return settingsItem(page, "secrets").locator('[data-part="secrets"]');
}

const sentItems = (world: LocalWorld, name: string) => world.calls.filter((c) => c.name === name).map((c) => c.item);

// どの作業も、会話か一覧を開いている所から始め、終わりの表示まで進める
const TASK_FLOWS: Record<ActionTaskName, (page: Page, user: ActionCounter) => Promise<void>> = {
  // 登録を押すと、名前・値・「登録」がスクロールせずに並ぶ。ツールは選ばず、渡すプロジェクトは候補が 1 つなので選んである
  "A1 自分のシークレットを 1 件登録する": async (page, user) => {
    const world = await openWithSecrets(page);
    const secrets = await openMySecrets(page, user);
    await user.press(secrets.getByRole("button", { name: "シークレットを登録" }));
    const [name, value, register] = [secrets.getByLabel("名前", { exact: true }), secrets.getByLabel("値", { exact: true }), secrets.getByRole("button", { name: "登録", exact: true })];
    for (const target of [name, value, register]) await expect(target).toBeInViewport();
    await user.fill(name, SECRET_NAME);
    await user.fill(value, SECRET_VALUE);
    await user.press(register);
    await expect(secrets.locator(`[data-secret="${SECRET_NAME}"]`)).toBeVisible();
    expect(sentItems(world, "secrets.create")).toEqual([expect.objectContaining({ holder: "user", name: SECRET_NAME, project_ids: [SECRETS_PROJECT] })]);
  },
  // 「変更」を押した行のすぐ下に値の欄が出る
  "A2 自分のシークレットの値を変える": async (page, user) => {
    const world = await openWithSecrets(page, true);
    const secrets = await openMySecrets(page, user);
    await user.press(secrets.getByRole("button", { name: `${SECRET_NAME} を変更` }));
    const pane = secrets.locator(`[data-secret="${SECRET_NAME}"] + [data-part="secret-pane"]`);
    await user.fill(pane.getByLabel("新しい値"), SECRET_VALUE);
    await user.press(pane.getByRole("button", { name: "保存", exact: true }));
    await expect(secrets.getByText("シークレットを変更しました")).toBeVisible();
    expect(sentItems(world, "secrets.update")).toEqual([expect.objectContaining({ value: SECRET_VALUE, version: 1 })]);
  },
  // 値は二度と表示できず戻せないので、削除の確認は残す
  "A3 自分のシークレットを削除する": async (page, user) => {
    const world = await openWithSecrets(page, true);
    const secrets = await openMySecrets(page, user);
    await user.press(secrets.getByRole("button", { name: `${SECRET_NAME} を削除` }));
    const dialog = page.getByRole("dialog");
    await user.press(dialog.getByRole("button", { name: "削除", exact: true }));
    await expect(secrets.locator(`[data-secret="${SECRET_NAME}"]`)).toHaveCount(0);
    expect(sentItems(world, "secrets.delete")).toHaveLength(1);
  },
  "A5 通知に詳しい内容を出す": async (page, user) => {
    await openDummy(page);
    const account = page.locator(".nd-account:visible");
    await user.press(account.getByRole("button").first());
    await user.press(account.getByRole("link", { name: "設定" }).first());
    const item = settingsItem(page, "notifications");
    await user.press(item.locator("> button"));
    await user.press(item.getByRole("button", { name: "詳しい内容を表示する", exact: true }));
    const dialog = page.getByRole("dialog");
    await user.press(dialog.getByRole("button", { name: "詳しい内容を表示する", exact: true }));
    await expect(dialog).toHaveCount(0);
  },
  "T3 プロジェクトを作成する": async (page, user) => {
    await openDummy(page);
    await user.press(page.locator("header").getByRole("button", { name: /すべてのチーム|全チーム/ }).first());
    await user.press(page.locator('a[href*="new=1"]:visible').first());
    const item = settingsItem(page, "projects");
    await user.fill(item.getByLabel("名前", { exact: true }), "acme-docs");
    await user.press(item.getByRole("radio", { name: "メイン" }).nth(2));
    await user.press(item.getByRole("button", { name: "作成", exact: true }));
    await expect(main(page).locator('[data-section="danger"]')).toBeVisible();
  },
  // チームのプロジェクトが 1 つなので、アカウント欄の「チーム」がそのプロジェクトの設定まで開く。登録の欄は A1 と同じ
  "T5 プロジェクトのシークレットを 1 件登録する": async (page, user) => {
    const world = await openWithSecrets(page);
    const account = page.locator(".nd-account:visible");
    await user.press(account.getByRole("button").first());
    await user.press(account.locator('[data-account="team"]'));
    const secrets = main(page).locator('[data-section="secrets"] [data-part="secrets"]');
    await user.press(secrets.getByRole("button", { name: "シークレットを登録" }));
    await user.fill(secrets.getByLabel("名前", { exact: true }), SECRET_NAME);
    await user.fill(secrets.getByLabel("値", { exact: true }), SECRET_VALUE);
    await user.press(secrets.getByRole("button", { name: "登録", exact: true }));
    await expect(secrets.locator(`[data-secret="${SECRET_NAME}"]`)).toBeVisible();
    expect(sentItems(world, "secrets.create")).toEqual([expect.objectContaining({ holder: "project", project_id: SECRETS_PROJECT, name: SECRET_NAME })]);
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
