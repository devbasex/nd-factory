import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json" with { type: "json" };
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json" with { type: "json" };
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { snapshotKinds } from "./support/device-db.ts";
import { type LocalWorld, listOf, newWorld, serveLocal } from "./support/local-server.ts";
import { goOffline, signInSaved, stubNetwork, USER_ID } from "./support/network.ts";

// 登録した ndf-home のリポジトリのテーマの一覧と文書（docs/nd-factory/detail/work-repository.md）。値は生成した見本

test.use({ serviceWorkers: "allow" });

const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const DETAIL = themesGetDoc.normal[0]!.item;
const DOCUMENT = "support/survey.md";

async function openList(page: Page): Promise<LocalWorld> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld({
    replies: {
      "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, work_project_id: PROJECT } },
      "themes.list": themesListDoc.normal[0],
      "themes.get": themesGetDoc.normal[0],
      "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: DETAIL.repository, primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]),
      "documents.list": listOf([
        {
          project_id: PROJECT,
          repository: DETAIL.repository,
          branch: "main",
          commit: DETAIL.commit,
          committed_at: "2026-01-02T03:04:05.000Z",
          pull_request: null,
          documents: [{ kind: "document", depth: 0, title: "問い合わせの分け方", path: DOCUMENT, format: "markdown", size: 100, listed: true, changed: false }],
          outline_errors: [],
          truncated: false,
          untitled: 0,
        },
      ]),
      "documents.get": { ok: true, item: { project_id: PROJECT, repository: DETAIL.repository, commit: DETAIL.commit, path: DOCUMENT, format: "markdown", text: "# 問い合わせの分け方\n\n種類ごとに数える" } },
    },
  });
  await serveLocal(page, world);
  await signInSaved(page, "/me?item=work");
  await expect(page.locator("[data-theme]")).toHaveCount(2);
  return world;
}

const main = (page: Page) => page.locator("main");

test("登録した ndf-home のリポジトリのテーマの一覧から、ねらい・決めたことと理由・まだ決めていないことと、文書を読める", async ({ page }) => {
  await openList(page);
  await page.getByRole("link", { name: DETAIL.name }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(DETAIL.name);
  await expect(main(page).locator('[data-section="aim"]')).toContainText("製品を良くする提案");
  await expect(main(page).locator('[data-section="decisions"]')).toContainText("理由: 誤った返事を出したときの影響が大きい");
  await expect(main(page).locator('[data-section="undecided"]')).toContainText("効果を何で見るか");
  await expect(main(page).locator('[data-section="handed"]')).toContainText("まだありません");
  await page.getByRole("link", { name: "問い合わせの分け方" }).click();
  await expect(page.locator(".nd-docs-body")).toContainText("種類ごとに数える");
});

test("つながらない間に開き直しても、最後に受け取ったテーマの一覧と、開いたテーマを読める", async ({ page }) => {
  const world = await openList(page);
  await page.getByRole("link", { name: DETAIL.name }).click();
  await expect(main(page).locator('[data-section="aim"]')).toContainText("製品を良くする提案");
  await expect.poll(() => snapshotKinds(page)).toEqual(expect.arrayContaining(["self", "themes", "theme"]));

  await goOffline(page);
  const before = world.calls.length;
  await page.goto("/me?item=work");
  await expect(page.locator(".nd-banner")).toContainText("オフライン");
  await expect(page.locator("[data-theme]")).toHaveCount(2);
  await page.getByRole("link", { name: DETAIL.name }).click();
  await expect(main(page).locator('[data-section="decisions"]')).toContainText("送るのは担当者にする");
  // テーマのページを直に開き直しても読める
  await page.reload();
  await expect(main(page).locator('[data-section="undecided"]')).toContainText("効果を何で見るか");
  expect(world.calls).toHaveLength(before);
});
