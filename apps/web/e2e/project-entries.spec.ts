import { expect, type Locator, type Page, test } from "@playwright/test";
import { assertActions, countTaskActions } from "./support/action-tasks.ts";
import { listOf, type LocalWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { projectsPane } from "./support/projects-page.ts";
import { PROJECT_IDS, SECRETS_PROJECT, SECRETS_TEAM_ID, TALK_PATH, talkOfProject } from "./support/secrets-world.ts";

// プロジェクトの設定の入口と、設定が開くまでに押す回数（docs/nd-factory/project-settings.md の「入口」。#2319）

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SETTINGS = `/p/${SECRETS_PROJECT}/settings`;

async function open(page: Page, world: LocalWorld, path = TALK_PATH): Promise<LocalWorld> {
  world.replies["project_transfers.list"] = listOf([]);
  const ready = ["github", "claude"].map((kind) => ({ kind, name: kind === "claude" ? "main" : null, state: "ready", usage_percent: null, resets_at: null }));
  world.replies["ndf_auths.get"] = { ok: true, item: { machine_id: MACHINE, statuses: ready, reported_at: "2026-01-02T23:59:00.000Z", running_sessions: 0, unused: [], logins: [] } };
  const repository = (n: number, github_repo: string) => ({ repo_id: `repo_01935b4e-7c2a-7d10-8f3e-00000000a20${n}`, project_id: SECRETS_PROJECT, github_repo, primary: n === 1, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] });
  world.replies["repositories.list"] = listOf([repository(1, "acme/web"), repository(2, "acme/api")]);
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  await signIn(page, path);
  await expect(page.locator(path === TALK_PATH ? ".nd-local-head" : "main [data-settings]")).toBeVisible({ timeout: 10_000 });
  return world;
}

/** press を押し終えたら設定が開いていて、押した回数が決めた数であることを見る */
async function opensIn(page: Page, entry: string, presses: number, targets: readonly Locator[]): Promise<void> {
  const user = countTaskActions();
  for (const target of targets) await user.press(target);
  await expect(page).toHaveURL(new RegExp(`${SETTINGS}$`));
  await expect(projectsPane(page).locator('[data-item="repositories"]')).toBeVisible();
  assertActions(entry, user.count(), presses);
}

const headProject = (page: Page) => page.locator('.nd-local-head [data-part="project"]');
const dialogOf = (page: Page) => page.getByRole("dialog", { name: "新しいセッション" });

async function openNewSession(page: Page): Promise<Locator> {
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("新しいセッション");
  await page.keyboard.press("Enter");
  await expect(dialogOf(page).getByLabel("PC")).toHaveValue(MACHINE);
  return dialogOf(page);
}

test("会話の見出しのプロジェクトの名前から、1 回で設定が開く。プロジェクトが 2 つ以上でも同じ", async ({ page }) => {
  const world = talkOfProject(SECRETS_PROJECT);
  world.replies["projects.list"] = listOf(Object.entries(PROJECT_IDS).map(([name, project_id]) => ({ project_id, team_id: SECRETS_TEAM_ID, name, shared_document_repository: null })));
  await open(page, world);
  await expect(headProject(page)).toHaveText("acme-web");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await opensIn(page, "会話の見出し", 1, [headProject(page)]);
});

for (const [scene, project] of [
  ["セッションのコンテナの無い会話", null],
  ["見えないプロジェクトの会話", "prj_01935b4e-7c2a-7d10-8f3e-00000000a099"],
] as const) {
  test(`${scene}の見出しには、プロジェクトの名前を出さない`, async ({ page }) => {
    await open(page, talkOfProject(project));
    // 置き場の行は出ていて、名前だけが無い
    await expect(page.locator(".nd-local-head > p.nd-note")).toContainText("web");
    await expect(headProject(page)).toHaveCount(0);
    await expect(page.locator(".nd-local-head")).not.toContainText(project ?? "acme-web");
  });
}

test("「新しいセッション」のプロジェクトの欄の横から、1 回で設定が開き、「入力に戻る」で書きかけの続きから始められる", async ({ page }) => {
  const world = talkOfProject(SECRETS_PROJECT);
  world.replies["session_secrets.list"] = listOf([{ secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f401", holder: "team", name: "ACME_REGISTRY_TOKEN", kind: "env", delivery: "ask", has_value: true }]);
  await open(page, world);
  const dialog = await openNewSession(page);
  await dialog.getByLabel("リポジトリ").selectOption("acme/api");
  await dialog.getByLabel("名前", { exact: false }).first().fill("在庫の一覧");
  await dialog.getByLabel("ブランチ").fill("feature/inventory");
  await dialog.getByLabel(/ACME_REGISTRY_TOKEN/).check();
  expect(await smallTargets(page)).toEqual([]);
  await opensIn(page, "新しいセッション", 1, [dialog.getByRole("link", { name: "このプロジェクトの設定", exact: true })]);
  await expect(dialog).toHaveCount(0);

  // 設定の項目を開いても残る
  await projectsPane(page).locator('[data-item="name"] .nd-settings-head').click();
  await projectsPane(page).locator('[data-part="kept"]').getByRole("button", { name: "入力に戻る" }).click();
  await expect(dialog.getByLabel("リポジトリ")).toHaveValue("acme/api");
  await expect(dialog.getByLabel("ブランチ")).toHaveValue("feature/inventory");
  await expect(dialog.getByLabel(/ACME_REGISTRY_TOKEN/)).toBeChecked();
  await expect(projectsPane(page).locator('[data-part="kept"]')).toHaveCount(0);
  world.replies["session_containers.create"] = { ok: true, item: { session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e411", state: "preparing" } };
  await expect(dialog.getByLabel("PC")).toHaveValue(MACHINE);
  await dialog.getByRole("button", { name: "開始" }).click();
  await expect
    .poll(() => world.calls.filter((c) => c.name === "session_containers.create").map((c) => c.item))
    .toEqual([expect.objectContaining({ repository: "acme/api", name: "在庫の一覧", branch: "feature/inventory", secret_ids: ["sec_01935b4e-7c2a-7d10-8f3e-00000000f401"] })]);
});

test("何も書かずに「このプロジェクトの設定」を開いたら、「入力に戻る」を出さない", async ({ page }) => {
  await open(page, talkOfProject(SECRETS_PROJECT));
  const dialog = await openNewSession(page);
  await opensIn(page, "新しいセッション", 1, [dialog.getByRole("link", { name: "このプロジェクトの設定", exact: true })]);
  await expect(projectsPane(page).locator('[data-part="kept"]')).toHaveCount(0);
});

test("検索・コマンドの候補から、1 回で設定が開く", async ({ page }) => {
  await open(page, talkOfProject(SECRETS_PROJECT));
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("プロジェクトの設定 acme-web");
  await opensIn(page, "検索・コマンドの候補", 1, [page.getByRole("option").first()]);
});

test("アカウントのメニューの「プロジェクト」から、2 回で設定が開く", async ({ page }) => {
  await open(page, talkOfProject(SECRETS_PROJECT));
  const account = page.locator(".nd-account:visible");
  const link = account.locator('[data-account="projects"]');
  await account.getByRole("button").first().click();
  await expect(link).toHaveAttribute("href", SETTINGS);
  await account.getByRole("button").first().click();
  await expect(link).toBeHidden();
  await opensIn(page, "アカウントのメニュー", 2, [account.getByRole("button").first(), link]);
});

test("設定の区分「プロジェクト」から、1 回で設定が開く", async ({ page }) => {
  await open(page, talkOfProject(SECRETS_PROJECT), "/me");
  const tab = page.locator('main .nd-settings-tabs [data-tab="projects"]');
  await expect(tab).toHaveAttribute("href", SETTINGS);
  await opensIn(page, "設定の区分", 1, [tab]);
});
