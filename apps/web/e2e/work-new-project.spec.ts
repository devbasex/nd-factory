import diffsDoc from "@nd-factory/contracts/generated/dummy/consultation_diffs.list.json" with { type: "json" };
import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json" with { type: "json" };
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json" with { type: "json" };
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { type LocalWorld, humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signInSaved, stubNetwork, USER_ID } from "./support/network.ts";

// テーマの画面の「新しいプロジェクトにする」（#822。docs/nd-factory/detail/work-repository.md の「新しいプロジェクトにする」）。
// 値は生成した見本と作り物。作るリポジトリは acme/shop。3 つの幅の枠（360px・768px・1280px）で打つ

test.use({ serviceWorkers: "allow" });

const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const CREATED = "prj_01935b4e-7c2a-7d10-8f3e-00000000a013";
const DETAIL = themesGetDoc.normal[0]!.item;
const DIFF = diffsDoc.normal[0]!.items[0]!;
const SESSION = DIFF.session_id;

async function openTheme(page: Page, hands: Record<string, unknown>[] = []): Promise<LocalWorld> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const container = {
    machine_id: DIFF.machine_id,
    session_id: SESSION,
    project_id: PROJECT,
    repository: DETAIL.repository,
    branch: null,
    name: null,
    short_id: 21,
    repository_facts: null,
    consultation: { theme_id: DETAIL.theme_id, web: false, push: null, handover: null },
    continued_run: null,
    dismissed_runs: [],
    dismissed_items: [],
    state: "running",
    step: null,
    problem: null,
    unsaved: null,
    created_at: "2026-01-02T23:00:00.000Z",
    updated_at: "2026-01-02T23:59:00.000Z",
  };
  const world = newWorld({
    session: sessionRow({ machine_id: DIFF.machine_id, container_id: SESSION, place: { name: null } }),
    replies: {
      "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, work_project_id: PROJECT } },
      "themes.list": themesListDoc.normal[0],
      "themes.get": themesGetDoc.normal[0],
      "consultation_diffs.list": listOf([]),
      "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
      "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "ndf-home", shared_document_repository: null }]),
      "repositories.list": (item: Record<string, unknown>) =>
        listOf(item["project_id"] === PROJECT ? [{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a101", project_id: PROJECT, github_repo: DETAIL.repository, primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }] : []),
      "session_containers.list": listOf([container]),
      // チームの導入で読めるリポジトリ。ndf-home のリポジトリは選べない
      "github_installations.list": listOf([{ installation_id: 1, team_id: TEAM, account: "acme", state: "active", repositories: [DETAIL.repository, "acme/shop"], private_repositories: [DETAIL.repository, "acme/shop"], readers: null }]),
      "projects.create": { ok: true, item: { project_id: CREATED, team_id: TEAM } },
      "repositories.get": { ok: true, item: { project_id: CREATED, repository: "acme/shop", private: true } },
      "consultations.hand": () => hands.shift() ?? { ok: true, item: { session_id: SESSION, state: "running" } },
    },
  });
  pushLines(world, [humanLine(1)]);
  await serveLocal(page, world);
  await signInSaved(page, "/me?item=work");
  await page.getByRole("link", { name: DETAIL.name }).click();
  await expect(page.locator('[data-section="aim"]')).toContainText("製品を良くする提案");
  if (page.viewportSize()!.width < 1024) await page.getByRole("button", { name: "相談", exact: true }).click();
  return world;
}

const panel = (page: Page) => page.locator('[data-part="new-project"]');

async function write(page: Page): Promise<void> {
  await panel(page).getByLabel("名前", { exact: true }).fill("acme-shop");
  await panel(page).getByLabel("チーム").selectOption({ label: "acme" });
  await expect(panel(page).getByLabel("メインリポジトリ").locator("option")).toHaveText(["選んでください", "acme/shop"]);
  await panel(page).getByLabel("メインリポジトリ").selectOption("acme/shop");
  await panel(page).locator('[data-part="hand-issue"] input').fill("お店の受付を作る");
  await panel(page).locator('[data-part="hand-issue"] textarea').fill("予約の受付を Web で受ける。\n");
}

test("名前・チーム・リポジトリ・最初の Issue を決め、読んで印を付けたら、プロジェクトと Issue 1 件を作る", async ({ page }) => {
  const world = await openTheme(page);
  await write(page);
  const send = panel(page).getByRole("button", { name: "プロジェクトと Issue を作成" });
  await expect(send).toBeDisabled();
  await panel(page).getByLabel("人に見せてはいけないことが無いか、読みました").check();
  await send.click();
  await expect.poll(() => world.calls.filter((c) => c.name === "consultations.hand").length).toBe(1);
  expect(world.calls.filter((c) => c.name === "projects.create").map((c) => c.item)).toEqual([expect.objectContaining({ team_id: TEAM, name: "acme-shop", primary_repository: "acme/shop" })]);
  expect(world.calls.find((c) => c.name === "consultations.hand")!.item).toMatchObject({ project_id: CREATED, repository: "acme/shop", private: true, texts: { issues: [{ title: "お店の受付を作る", body: "予約の受付を Web で受ける。\n" }], mvv: null } });
});

test("Issue の作成を断られてもプロジェクトは残り、Issue だけを作り直す", async ({ page }) => {
  const world = await openTheme(page, [{ ok: false, status: 409, reason: "visibility_changed" }]);
  await write(page);
  await panel(page).getByLabel("人に見せてはいけないことが無いか、読みました").check();
  await panel(page).getByRole("button", { name: "プロジェクトと Issue を作成" }).click();
  await expect(panel(page).locator('[data-part="new-project-created"]')).toContainText("acme-shop");
  await panel(page).getByRole("button", { name: "Issue だけを再作成" }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "consultations.hand").length).toBe(2);
  expect(world.calls.filter((c) => c.name === "projects.create")).toHaveLength(1);
});
