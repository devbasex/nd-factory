import { expect, type Locator, type Page, test } from "@playwright/test";
import { assertActions, countTaskActions } from "./support/action-tasks.ts";
import { listOf, type LocalWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { projectsPane } from "./support/projects-page.ts";
import { SECRETS_PROJECT, TALK_PATH, talkOfProject } from "./support/secrets-world.ts";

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

const dialogOf = (page: Page) => page.getByRole("dialog", { name: "新しいセッション" });

async function openNewSession(page: Page): Promise<Locator> {
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "セッション・プロジェクト・設定・操作を探す" }).fill("新しいセッション");
  await page.keyboard.press("Enter");
  await expect(dialogOf(page).getByLabel("PC")).toHaveValue(MACHINE);
  return dialogOf(page);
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
