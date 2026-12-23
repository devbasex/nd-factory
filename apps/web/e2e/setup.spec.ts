import { expect, type Page, test } from "@playwright/test";
import { signIn, stubNetwork } from "./support/network.ts";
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
