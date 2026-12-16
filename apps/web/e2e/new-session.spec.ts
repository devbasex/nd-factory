import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 新しいセッション（#627）。始める → 準備 → 会話ができるまで。勧める作業は入力欄に入れるだけで、送らない

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a101";

const container = (over: Record<string, unknown>) => ({
  machine_id: MACHINE,
  session_id: SES,
  project_id: PROJECT,
  repository: "acme/web",
  branch: null,
  name: null,
  repository_facts: null, continued_run: null, dismissed_runs: [],
  consultation: null,
  state: "preparing",
  step: "image",
  problem: null,
  unsaved: null,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: "2026-01-02T23:59:00.000Z",
  ...over,
});

const issue = (number: number) => ({
  project_id: PROJECT,
  repository: "acme/web",
  issue: `acme/web#${number}`,
  number,
  title: `Issue ${number}`,
  url: `https://github.com/acme/web/issues/${number}`,
  author: "acme-dev",
  milestone: null,
  rank: null,
  updated_at: "2026-01-02T00:00:00.000Z",
});

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

// kinds は使える認証の種類
const auths = (...kinds: string[]) => ({
  ok: true,
  item: { machine_id: MACHINE, statuses: kinds.map((kind) => ({ kind, name: kind === "claude" ? "main" : null, state: "ready", usage_percent: null, resets_at: null })), reported_at: "2026-01-02T23:59:00.000Z", running_sessions: 0, logins: [] },
});

function projectWorld(): LocalWorld {
  const world = newWorld();
  world.machine = { ...world.machine, free_memory_bytes: 8 * 1024 ** 3 };
  world.replies["teams.list"] = listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]);
  world.replies["projects.list"] = listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web" }]);
  world.replies["repositories.list"] = listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a201", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]);
  world.replies["session_containers.list"] = listOf([]);
  world.replies["ndf_auths.get"] = auths("github", "claude");
  return world;
}

const steps = (page: Page) => page.locator("[data-step]");

test("プロジェクトとマシンを選んで始め、準備の段階を見て、会話で勧める作業を入力欄へ入れられる", async ({ page }) => {
  const world = projectWorld();
  world.replies["session_containers.create"] = { ok: true, item: { session_id: SES, state: "preparing" } };
  world.replies["issue_candidates.list"] = listOf([101, 102, 103].map(issue));
  world.replies["local_inputs.list"] = listOf([]);
  await serveLocal(page, world);
  await signIn(page, "/");

  // 始める（2 手: ダイアログを開く → 開始）
  await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("PC")).toHaveValue(MACHINE);
  await expect(dialog).toContainText("書き込み権限のある人が作成した Issue だけ");
  world.replies["session_containers.list"] = listOf([container({ step: "repository" })]);
  await dialog.getByRole("button", { name: "開始" }).click();
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SES}/sessions/${SES}`));
  expect(world.calls.find((c) => c.name === "session_containers.create")?.item).toMatchObject({ machine_id: MACHINE, repository: "acme/web", project_id: PROJECT });

  // 準備の段階が出る
  await expect(page.getByRole("heading", { name: "セッションを準備しています" })).toBeVisible();
  await expect(steps(page).filter({ hasText: "コンテナを作成" })).toHaveAttribute("data-step-state", "done");
  await expect(steps(page).filter({ hasText: "リポジトリをクローン" })).toHaveAttribute("data-step-state", "running");

  // 準備が終わり、Claude の会話ができたら、会話へ移る
  world.replies["session_containers.list"] = listOf([container({ state: "running", step: null })]);
  world.session = sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1" });
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SES}/sessions/claude-1`), { timeout: 10_000 });

  // 開始の画面が、未着手の Issue の開発を勧める。押すと入力欄に入るだけで、送らない
  const start = page.locator('[data-part="start"]');
  await expect(start).toHaveAttribute("data-situation", "openIssues");
  await start.locator("[data-suggestion]").click();
  const field = page.locator(".nd-composer textarea");
  await expect(field).toHaveValue(/実行する順番の案を見せてください/);
  await expect(field).toBeFocused();
  await start.getByRole("button", { name: "バグを調査する" }).click();
  await expect(field).toHaveValue("次の不具合の原因を調査してください。");
  expect(world.calls.filter((c) => c.name === "local_inputs.create")).toEqual([]);
});

test("NDF の認証の足りないマシンでは始められず、直す画面へ移れる", async ({ page }) => {
  const world = projectWorld();
  world.replies["ndf_auths.get"] = auths("github");
  await serveLocal(page, world);
  await signIn(page, "/");
  await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  const reason = dialog.locator('[data-machine-block="authMissing"]');
  await expect(reason).toContainText("acme-pc: 必須の NDF の認証");
  await expect(dialog.getByLabel("PC")).not.toHaveValue(MACHINE);
  await dialog.getByRole("button", { name: "開始" }).click();
  await expect(dialog).toBeVisible();
  expect(world.calls.some((c) => c.name === "session_containers.create")).toBe(false);

  await reason.getByRole("link", { name: "NDF の認証を設定する" }).click();
  await expect(page).toHaveURL(new RegExp(`/me/machines\\?machine=${MACHINE}&item=auth$`));
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-part="ndf-auth-claude"]')).toBeVisible();
});

test("準備に失敗したら、段階と直し方とやり直すボタンを出す", async ({ page }) => {
  const world = newWorld();
  world.replies["session_containers.list"] = listOf([container({ state: "failed", step: "access", problem: { code: "github_login_required", text: "gh auth login" } })]);
  world.replies["session_containers.resume"] = { ok: true, item: { session_id: SES, state: "resuming" } };
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/${SES}`);
  await expect(page.getByRole("heading", { name: "準備に失敗しました" })).toBeVisible();
  await expect(steps(page).filter({ hasText: "リポジトリへの権限を確認" })).toHaveAttribute("data-step-state", "failed");
  await expect(page.locator('[data-part="prep-problem"]')).toContainText("PC の GitHub のログインが必要です");
  await page.getByRole("button", { name: "やり直す" }).click();
  await expect.poll(() => world.calls.some((c) => c.name === "session_containers.resume")).toBe(true);
});
