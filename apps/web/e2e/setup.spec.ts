import { expect, type Page, test } from "@playwright/test";
import { signIn, stubNetwork } from "./support/network.ts";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";

// サインイン直後のセットアップ（#630）。最初の 1 人と招待された人の 2 つの道順を最後まで通し、途中で閉じて開き直すと続きから始まる。
// 済んだかは今の状態から決めるので、作り物のサーバーの答えを変えて、設定の画面で済ませた分を表す

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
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

test("最初の 1 人は、5 つのステップを今の状態から進め、終えると左の列の「セットアップ」が消える", async ({ page }) => {
  const world = freshWorld([]);
  await serveLocal(page, world);
  await signIn(page, "/");

  // 最初の画面からセットアップへ移る
  await expect(page).toHaveURL(/\/setup$/);
  await expect(page.getByRole("heading", { name: "nd-factory へようこそ" })).toBeVisible();
  await expect(page.locator("[data-setup-step]")).toHaveCount(5);
  await expect(entry(page)).toContainText("あと 5 ステップ");
  await expect(step(page, "team")).toHaveAttribute("data-step-state", "open");
  await expect(step(page, "github")).toHaveAttribute("data-step-state", "blocked");

  // 1. チームを作成（設定と同じダイアログ）。作っても R9 へ移らず、次のステップを出す
  world.replies["teams.list"] = listOf([OWNER]);
  await step(page, "team").getByRole("button", { name: "チームを作成" }).click();
  await page.getByRole("dialog", { name: "チームを作成" }).getByRole("button", { name: "作成" }).click();
  await expect(step(page, "team")).toHaveAttribute("data-step-state", "done");
  await expect(page).toHaveURL(/\/setup$/);
  // 持ち主のチームができても、サーバーの側の無い月間上限額の入口は「あとで設定できること」に出さない（#958）
  await expect(page.locator(".nd-setup-later")).toContainText("メンバーを招待");
  await expect(page.locator(".nd-setup-later")).not.toContainText("月間上限額");

  // 2. GitHub と接続。承認を待つ間も、マシンの登録へ進める。最初のセッションは待つ
  await expect(step(page, "github")).toHaveAttribute("data-step-state", "open");
  await expect(step(page, "github").getByRole("link", { name: "GitHub App 連携を設定する" })).toHaveAttribute("href", `/t/${TEAM}?item=github`);
  await expect(step(page, "machine")).toHaveAttribute("data-step-state", "open");
  await expect(step(page, "session")).toContainText("「GitHub App 連携」を済ませると進められます");

  // 3. マシンを登録（設定から開くのと同じ R20 へ移る）
  await expect(step(page, "machine").getByRole("link", { name: "PC を登録する" })).toHaveAttribute("href", "/me/machines/new");

  // 設定の画面で 2〜4 を済ませた後に戻ると、最初のセッションへ進める
  world.replies["github_installations.list"] = listOf([{ installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories: ["acme/web"], private_repositories: [], readers: null }]);
  world.replies["machines.list"] = listOf([world.machine]);
  world.replies["ndf_auths.get"] = AUTHS(world.machine["machine_id"]);
  // 最初の画面へ戻ると、セットアップの途中なので R18 へ移り、読み直す（左の列は狭い幅では隠れるので、どの幅でも出るヘッダーから戻る）
  await page.getByRole("banner").getByRole("link", { name: "nd-factory" }).click();
  await expect(page).toHaveURL(/\/setup$/);
  await expect(step(page, "auth")).toHaveAttribute("data-step-state", "done", { timeout: 10_000 });
  await expect(step(page, "session")).toHaveAttribute("data-step-state", "open");
  await expect(entry(page)).toContainText("あと 1 ステップ");

  // 5. 最初のセッションを開始（「新しいセッション」と同じダイアログ）
  await step(page, "session").getByRole("button", { name: "セッションを開始" }).click();
  await expect(page.getByRole("dialog", { name: "新しいセッション" })).toBeVisible();
  await page.keyboard.press("Escape");

  // セッションができると、セットアップは終わり、左の列から消える
  world.replies["local_sessions.list"] = listOf([sessionRow()]);
  await expect(page.getByRole("heading", { name: "セットアップが完了しました" })).toBeVisible({ timeout: 10_000 });
  await expect(entry(page)).toHaveCount(0);
  await page.goto("/");
  await expect(page).not.toHaveURL(/\/setup$/);
});

test("招待された人は、チームの作成と GitHub との接続を出さず、参加したチームを見せる", async ({ page }) => {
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

  // マシンと認証を済ませると、GitHub を待たずに最初のセッションへ進める
  world.replies["machines.list"] = listOf([world.machine]);
  world.replies["ndf_auths.get"] = AUTHS(world.machine["machine_id"]);
  await page.reload();
  await expect(step(page, "session")).toHaveAttribute("data-step-state", "open", { timeout: 10_000 });
  world.replies["local_sessions.list"] = listOf([sessionRow()]);
  await expect(page.getByRole("heading", { name: "セットアップが完了しました" })).toBeVisible({ timeout: 10_000 });
  await expect(entry(page)).toHaveCount(0);
});

test("途中で閉じて開き直すと、最初の画面から続きのステップが開く", async ({ page }) => {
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
  await expect(entry(page)).toContainText("あと 3 ステップ");
});
