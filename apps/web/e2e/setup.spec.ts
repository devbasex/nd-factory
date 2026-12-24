import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { signIn, stubNetwork, USER_ID } from "./support/network.ts";
import { CREATED_SESSION, firstSetupWorld, PROJECT, TEAM } from "./support/first-setup.ts";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";

// サインイン直後のセットアップ（#630・#1542）。最初の 1 人と招待された人の 2 つの道順を通し、途中で閉じて開き直すと続きから始まる。
// 各ステップは R18 の中で済ませ、最初のセッションは 1 手で始める。サインインから最初のセッションまでのアクションの数は budget.spec.ts の F1 が数える。
// 済んだかは今の状態から決めるので、作り物のサーバーの答えを変えて、設定のページで済ませた分を表す

const OWNER = { team_id: TEAM, name: "acme", my_role: "owner" };
const MEMBER = { team_id: TEAM, name: "globex", my_role: "member" };
const AUTHS = (machineId: unknown) => ({
  ok: true,
  item: {
    machine_id: machineId,
    statuses: [
      { kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null },
      { kind: "claude", name: "main", state: "ready", usage_percent: 10, resets_at: null },
    ],
    reported_at: "2026-01-03T00:00:00.000Z",
    running_sessions: 0,
    unused: [],
    logins: [],
  },
});

// まだ何も無い利用者。チーム・マシン・セッションが無い
function freshWorld(teams: readonly unknown[]): LocalWorld {
  const world = newWorld({ session: null });
  world.replies = {
    "teams.list": listOf(teams),
    "projects.list": listOf([]),
    "repositories.list": listOf([]),
    "machines.list": listOf([]),
    "local_sessions.list": listOf([]),
    "session_containers.list": listOf([]),
    "github_installations.list": listOf([]),
    "ndf_auths.get": { ok: true, item: { machine_id: world.machine["machine_id"], statuses: [], reported_at: null, running_sessions: 0, unused: [], logins: [] } },
    "teams.create": { ok: true, item: { team_id: TEAM } },
  };
  return world;
}

const step = (page: Page, id: string) => page.locator(`[data-setup-step="${id}"]`);
const entry = (page: Page) => page.locator('[data-part="setup-entry"]');

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("最初の 1 人は、6 つのステップを R18 の中で進め、終えると左の列の「セットアップ」が消える", async ({ page }) => {
  const world = await firstSetupWorld(page);
  await serveLocal(page, world);
  await signIn(page, "/");

  // 最初のページからセットアップへ移る
  await expect(page).toHaveURL(/\/setup$/);
  await expect(page.getByRole("heading", { name: "nd-factory へようこそ" })).toBeVisible();
  await expect(page.locator("[data-setup-step]")).toHaveCount(6);
  await expect(entry(page)).toContainText("あと 6 ステップ");
  await expect(step(page, "github")).toHaveAttribute("data-step-state", "blocked");

  // 1. チームを作成。名前の入った欄の「作成」をその場で押し、ダイアログを開かない。作っても R9 へ移らない
  await expect(step(page, "team").getByLabel("名前", { exact: true })).not.toHaveValue("");
  await step(page, "team").getByRole("button", { name: "作成", exact: true }).click();
  await expect(step(page, "team")).toHaveAttribute("data-step-state", "done");
  await expect(page).toHaveURL(/\/setup$/);
  // 持ち主のチームができても、サーバーの側の無い月間上限額の入口は「あとで設定できること」に出さない（#958）
  await expect(page.locator(".nd-setup-later")).toContainText("メンバーを招待");
  await expect(page.locator(".nd-setup-later")).not.toContainText("月間上限額");

  // 2. GitHub App 連携。承認を待つ間も、PC の登録へ進める。最初のセッションは待つ
  await expect(step(page, "machine")).toHaveAttribute("data-step-state", "open");
  await expect(step(page, "session")).toContainText("「GitHub App 連携」を済ませると進められます");
  // GitHub から戻ると、設定でなくセットアップへ戻り、選ぶ欄を出さずに接続まで済む
  await step(page, "github").getByRole("button", { name: "GitHub App インストール" }).click();
  await expect(step(page, "github")).toHaveAttribute("data-step-state", "done", { timeout: 15_000 });
  await expect(page).toHaveURL(/\/setup$/);
  expect(world.calls.filter((c) => c.name === "github_installations.link").map((c) => c.item)).toEqual([expect.objectContaining({ team_id: TEAM, installation_id: 1001, repository_ids: [2001] })]);

  // 3. PC の登録は、R20 へ移らずにステップの中でコマンドを出す
  await expect(step(page, "machine").locator('[data-part="machine-register"]')).toContainText("nd-runtime setup --code");
  world.machineSide("installed");
  await expect(step(page, "machine")).toHaveAttribute("data-step-state", "done", { timeout: 15_000 });
  await expect(page).toHaveURL(/\/setup$/);

  // 4. NDF の認証は続けて許可（R14）へ移り、押さずに 1 件目を始める（start=1。そこでの操作は budget.spec.ts の F1 が通す）
  await expect(step(page, "auth").getByRole("link", { name: "認証を設定する" })).toHaveAttribute("href", `/me?item=auth&machine=${String(world.machine["machine_id"])}&start=1`);
});

test("プロジェクトを作った後にセッションを始められなくても、プロジェクトを残し、同じ所の「セッションを開始」で作り直さずに始める", async ({ page }) => {
  const world = await firstSetupWorld(page, { sessionFails: 1, authReady: true });
  world.machineSide("installed");
  await serveLocal(page, world);
  await signIn(page, "/");
  await expect(page).toHaveURL(/\/setup$/);
  // PC と認証はそろっている。チームと GitHub を済ませる
  await step(page, "team").getByRole("button", { name: "作成", exact: true }).click();
  await step(page, "github").getByRole("button", { name: "GitHub App インストール" }).click();
  const session = step(page, "session");
  await expect(session).toHaveAttribute("data-step-state", "open", { timeout: 15_000 });
  await expect(session.locator('[data-part="first-session-plan"]')).toContainText("プロジェクト「web」（メインのリポジトリは acme/web）を作成し、acme-pc で開始します。");

  await session.getByRole("button", { name: "プロジェクトを作成してセッションを開始" }).click();
  // 開始は断られた。プロジェクトは残り、同じ所に「セッションを開始」が出る
  const again = session.getByRole("button", { name: "セッションを開始", exact: true });
  await expect(again).toBeVisible({ timeout: 10_000 });
  await expect(session.getByRole("button", { name: "プロジェクトを作成してセッションを開始" })).toHaveCount(0);
  await again.click();
  await expect(page.getByRole("heading", { name: "セッションを準備しています" })).toBeVisible({ timeout: 10_000 });
  expect(world.calls.filter((c) => c.name === "projects.create")).toHaveLength(1);
  expect(world.calls.filter((c) => c.name === "session_containers.create").map((c) => c.item["project_id"])).toEqual([PROJECT, PROJECT]);
});

test("招待された人は、チームの作成と GitHub との接続を出さず、チームのプロジェクトで「セッションを開始」だけを押して始める", async ({ page }) => {
  const world = freshWorld([MEMBER]);
  await serveLocal(page, world);
  await signIn(page, "/");

  await expect(page).toHaveURL(/\/setup$/);
  await expect(page.getByRole("heading", { name: "globex に参加しました" })).toBeVisible();
  await expect(page.locator("[data-setup-step]")).toHaveCount(4);
  await expect(step(page, "join")).toHaveAttribute("data-step-state", "done");
  await expect(step(page, "join")).toContainText("参加するチーム: globex");
  await expect(step(page, "team")).toHaveCount(0);
  await expect(step(page, "github")).toHaveCount(0);
  await expect(entry(page)).toContainText("あと 3 ステップ");
  // 持ち主のチームが無いので、GitHub の導入は読まない
  expect(world.calls.some((c) => c.name === "github_installations.list")).toBe(false);

  // マシンと認証を済ませると、GitHub を待たずに最初のセッションへ進める。チームのプロジェクトがあるので作らない
  world.replies["machines.list"] = listOf([world.machine]);
  world.replies["ndf_auths.get"] = AUTHS(world.machine["machine_id"]);
  world.replies["projects.list"] = listOf([{ project_id: PROJECT, team_id: TEAM, name: "globex-web", shared_document_repository: null }]);
  world.replies["repositories.list"] = listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a201", project_id: PROJECT, github_repo: "globex/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]);
  world.replies["session_containers.create"] = { ok: true, item: { session_id: CREATED_SESSION, state: "preparing" } };
  await page.reload();
  const session = step(page, "session");
  await expect(session).toHaveAttribute("data-step-state", "open", { timeout: 10_000 });
  await expect(session.locator('[data-part="first-session-plan"]')).toContainText("プロジェクト「globex-web」（メインのリポジトリは globex/web）を、acme-pc で開始します。");
  await expect(session.getByRole("button", { name: "プロジェクトを作成してセッションを開始" })).toHaveCount(0);
  await session.getByRole("button", { name: "セッションを開始", exact: true }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "session_containers.create").map((c) => c.item)).toEqual([expect.objectContaining({ project_id: PROJECT, repository: "globex/web", machine_id: world.machine["machine_id"] })]);
  expect(world.calls.some((c) => c.name === "projects.create")).toBe(false);

  // セッションができると、セットアップは終わり、左の列から消える
  world.replies["local_sessions.list"] = listOf([sessionRow()]);
  await page.goto("/setup");
  await expect(page.getByRole("heading", { name: "セットアップが完了しました" })).toBeVisible({ timeout: 10_000 });
  await expect(entry(page)).toHaveCount(0);
  await page.goto("/");
  await expect(page).not.toHaveURL(/\/setup$/);
});

test("途中で閉じて開き直すと、最初のページから続きのステップが開く", async ({ page }) => {
  const world = freshWorld([OWNER]);
  world.replies["machines.list"] = listOf([world.machine]);
  await serveLocal(page, world);
  await signIn(page, "/");
  await expect(page).toHaveURL(/\/setup$/);
  await expect(step(page, "team")).toHaveAttribute("data-step-state", "done");
  await expect(step(page, "machine")).toHaveAttribute("data-step-state", "done");
  await expect(step(page, "auth")).toHaveAttribute("data-step-state", "open");
  // 足りない認証の続けて許可を開き、開いてすぐ 1 件目を始める（#895・#1543）
  await expect(step(page, "auth").getByRole("link", { name: "認証を設定する" })).toHaveAttribute("href", `/me?item=auth&machine=${String(world.machine["machine_id"])}&start=1`);

  // 閉じて開き直す。保存した印でなく今の状態から、同じ続きが出る
  await page.goto("about:blank");
  await page.goto("/");
  await expect(page).toHaveURL(/\/setup$/);
  await expect(step(page, "team")).toHaveAttribute("data-step-state", "done");
  await expect(step(page, "machine")).toHaveAttribute("data-step-state", "done");
  await expect(step(page, "auth")).toHaveAttribute("data-step-state", "open");
  // GitHub App 連携・ndf-home の作成・NDF の認証・最初のセッション
  await expect(entry(page)).toContainText("あと 4 ステップ");
});

// 「残りの設定を続ける」（#2189。docs/nd-factory/mission-scenarios.md の「セットアップからのつなぎ」）。トグル mission_scenarios が On のときだけ、終わりのページに出す
const SOLO = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const WORK = "prj_01935b4e-7c2a-7d10-8f3e-00000000a102";
const MISSION = "ses_01935b4e-7c2a-7d10-8f3e-00000000e431";
const AT = "2026-01-02T23:59:00.000Z";

// セットアップを終えた、招待された人。home は ndf-home をつないであるか
function finishedWorld({ on, home }: { on: boolean; home: boolean }): LocalWorld {
  const world = freshWorld([MEMBER, ...(home ? [{ team_id: SOLO, name: "acme-dev", my_role: "member", solo: true }] : [])]);
  Object.assign(world.replies, {
    "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, work_project_id: home ? WORK : undefined } },
    "machines.list": listOf([world.machine]),
    "ndf_auths.get": AUTHS(world.machine["machine_id"]),
    "projects.list": listOf(home ? [{ project_id: WORK, team_id: SOLO, name: "ndf-home", shared_document_repository: null }] : []),
    "local_sessions.list": listOf([sessionRow()]),
    "themes.list": listOf([]),
    "local_inputs.list": listOf([]),
    "feature_flags.get": { ok: true, item: { flags: [{ name: "mission_scenarios", on }] } },
  });
  return world;
}
const continuing = (page: Page) => page.locator('[data-part="setup-continue"]');
const written = (world: LocalWorld) => world.calls.map((c) => c.name).filter((name) => /\.(create|update|delete|apply|revert)$/.test(name) && !name.startsWith("sessions."));

test("終わりのページの「残りの設定を続ける」を 1 回押すと、ミッションのセッションの開始のページに「設定を進める」の一覧が出る", async ({ page }) => {
  const world = finishedWorld({ on: true, home: true });
  const machine = String(world.machine["machine_id"]);
  world.replies["consultations.create"] = () => {
    // 準備が済み、会話ができたところまで進める
    const container = { machine_id: machine, session_id: MISSION, project_id: WORK, repository: "acme/ndf-home", branch: `mission/${MISSION}`, name: "設定を進める", short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: { theme_id: "thm_01935b4e-7c2a-7d10-8f3e-00000000c431", web: false, mission: true, push: null }, state: "running", step: null, problem: null, unsaved: null, created_at: AT, updated_at: AT };
    world.replies["session_containers.list"] = listOf([container]);
    world.replies["local_sessions.list"] = listOf([sessionRow({ container_id: MISSION, place: { name: "ndf-home" }, place_state: "running", session_id: "claude-1" })]);
    return { ok: true, item: { session_id: MISSION, state: "preparing" } };
  };
  await serveLocal(page, world);
  await signIn(page, "/setup");

  await expect(page.getByRole("heading", { name: "セットアップが完了しました" })).toBeVisible({ timeout: 10_000 });
  const button = continuing(page).getByRole("button", { name: "残りの設定を続ける" });
  await expect(button).toBeEnabled();
  expect(await continuing(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  // 押すまで何も始めない
  expect(written(world)).toEqual([]);
  await button.click();

  const list = page.locator('[data-part="mission-start"]').getByRole("region", { name: "設定を進める" });
  await expect(list.getByRole("button", { name: "初期設定" })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".nd-composer textarea")).toHaveValue("");
  // 始めるのはミッションのセッション 1 つだけで、会話への文も設定も送らない
  expect(written(world)).toEqual(["consultations.create"]);
  expect(world.calls.find((c) => c.name === "consultations.create")?.item).toMatchObject({ project_id: WORK, machine_id: machine, web: false });
});

test("ndf-home がまだ無ければ、終わりのページに ndf-home を作成して接続する案内を出す", async ({ page }) => {
  const world = finishedWorld({ on: true, home: false });
  await serveLocal(page, world);
  await signIn(page, "/setup");
  await expect(continuing(page).getByRole("link", { name: "ndf-home を接続" })).toBeVisible({ timeout: 10_000 });
  await expect(continuing(page).getByRole("button", { name: "残りの設定を続ける" })).toHaveCount(0);
});

test("トグル mission_scenarios が Off なら、終わりのページに「残りの設定を続ける」を出さない", async ({ page }) => {
  const world = finishedWorld({ on: false, home: true });
  await serveLocal(page, world);
  await signIn(page, "/setup");
  await expect(page.getByRole("heading", { name: "セットアップが完了しました" })).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => world.calls.some((c) => c.name === "feature_flags.get")).toBe(true);
  await expect(continuing(page)).toHaveCount(0);
});
