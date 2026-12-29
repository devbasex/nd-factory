import { expect, type Page, test } from "@playwright/test";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { projectsPane } from "./support/projects-page.ts";

// 設定の「プロジェクト」の、ページの移動と、端末に残した写し。並び・絞り込み・作成・移管の受け入れは、apps/web/test の projects-screen・project-settings の
// 単体テストが見る。R27 の一覧と、R28 の 1 つのプロジェクトの設定（docs/nd-factory/project-settings.md の「一覧」。#2316）

const idOf = (kind: string, n: number) => `${kind}_01935b4e-7c2a-7d10-8f3e-${n.toString(16).padStart(12, "0")}`;
const [ACME, LAB] = [idOf("team", 1), idOf("team", 2)];
const NOWHERE = idOf("prj", 999);

type Team = { team_id: string; name: string; my_role: "owner" | "member" };
type Project = { project_id: string; team_id: string; name: string; repositories: string[] };
// 作り物のサーバー。teams は本人の席のあるチームで、返すプロジェクトは API と同じく席のあるチームのものだけにする
type World = { teams: Team[]; projects: Project[] };

const projectOf = (n: number, team_id: string, repositories = [`acme/repo-${n}`]): Project => ({ project_id: idOf("prj", n), team_id, name: `project-${n}`, repositories });
const acme: Team = { team_id: ACME, name: "acme", my_role: "owner" };
const lab: Team = { team_id: LAB, name: "acme-lab", my_role: "member" };

async function open(page: Page, world: World, path: string) {
  const seen = () => world.projects.filter((p) => world.teams.some((team) => team.team_id === p.team_id));
  const listOf = (items: unknown[]) => ({ ok: true, items, next_cursor: null });
  const gone = { ok: false, status: 404, reason: "not_found" };
  const answers: Record<string, (item: Record<string, unknown>) => unknown> = {
    "teams.list": () => listOf(world.teams),
    "projects.list": () => listOf(seen().map(({ project_id, team_id, name }) => ({ project_id, team_id, name, shared_document_repository: null }))),
    "projects.get": (item) => {
      const found = seen().find((p) => p.project_id === item["project_id"]);
      if (found === undefined) return gone;
      const { project_id, team_id, name } = found;
      return { ok: true, item: { project_id, team_id, name, version: 1, transfer: null, running_sessions: 0, shared_document_repository: null, cloud_federation: null } };
    },
    "repositories.list": (item) => {
      const found = seen().find((p) => p.project_id === item["project_id"]);
      if (found === undefined) return gone;
      return listOf(found.repositories.map((github_repo, i) => ({ repo_id: `${found.project_id.replace("prj", "repo").slice(0, -1)}${i}`, project_id: found.project_id, github_repo, primary: i === 0, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] })));
    },
    "project_transfers.list": () => listOf([]),
    "teams.get": (item) => {
      const found = world.teams.find((team) => team.team_id === item["team_id"]);
      return found === undefined ? gone : { ok: true, item: { team_id: found.team_id, name: found.name, version: 1, created_at: "2026-01-01T00:00:00.000Z" } };
    },
    "seats.list": () => listOf([]),
    "invitations.list": () => listOf([]),
    "github_installations.list": () => listOf([]),
    "secrets.list": () => listOf([]),
    "session_containers.list": () => listOf([]),
  };
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op, request) => {
      const reply = answers[op];
      return reply === undefined ? undefined : { status: 200, json: (request.postDataJSON() as Record<string, unknown>[]).map(reply) };
    },
  });
  await signIn(page, path);
  await expect(page.locator("main [data-settings]")).toBeVisible();
}

const groups = (page: Page) => projectsPane(page).locator("[data-team]");
const rows = (page: Page) => projectsPane(page).locator("li[data-project]");
const pathOf = (page: Page) => new URL(page.url()).pathname + new URL(page.url()).search;
const teamIds = (page: Page) => groups(page).evaluateAll((all) => all.map((el) => el.getAttribute("data-team")));

async function fits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await overflowingLabels(page)).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);
}

test("前の URL から一覧へ移っても「戻る」で元のページへ戻れ、一覧から設定を開いて、開いた行へ戻る", async ({ page }) => {
  const only = projectOf(1, ACME, ["acme/web", "acme/ui", "acme/docs"]);
  await open(page, { teams: [acme], projects: [only] }, "/me");
  // 「チーム」の中にあった前の URL は、履歴を置き換えて移る（#2323）
  await page.goto(`/t/${ACME}?item=projects`);
  await expect.poll(() => pathOf(page)).toBe(`/projects?team=${ACME}`);
  await page.goBack();
  await expect.poll(() => pathOf(page)).toBe("/me");
  await page.goto("/projects");
  await expect(rows(page)).toHaveCount(1);
  await fits(page);

  await rows(page).getByRole("link").click();
  expect(pathOf(page)).toBe(`/p/${only.project_id}/settings`);
  await expect(projectsPane(page).getByRole("heading", { name: "project-1", exact: true })).toBeFocused();
  await expect(projectsPane(page).locator('[data-item="danger"]')).toBeVisible();
  // 項目を開け閉めしても、戻る先は変わらない
  await projectsPane(page).locator('[data-item="repositories"] .nd-settings-head').click();
  await expect(projectsPane(page).locator('[data-section="repositories"] [data-repository]')).toHaveCount(3);
  expect(pathOf(page)).toBe(`/p/${only.project_id}/settings?item=repositories`);
  await fits(page);
  await projectsPane(page).locator('[data-part="back-to-list"]').click();
  await expect(rows(page).getByRole("link")).toBeFocused();
  expect(pathOf(page)).toBe("/projects");

  // URL から直に開いたときは、割り当て先のチームを先頭にした一覧へ戻る
  await page.goto(`/p/${only.project_id}/settings`);
  await expect(projectsPane(page).getByRole("heading", { name: "project-1", exact: true })).toBeVisible();
  await projectsPane(page).locator('[data-part="back-to-list"]').click();
  expect(pathOf(page)).toBe(`/projects?team=${ACME}`);
});

test("席を失ったチームのプロジェクトは一覧に出ず、URL を開くと無いものと同じに出る（Value 9）", async ({ page }) => {
  const [mine, hidden] = [projectOf(1, ACME), { ...projectOf(2, LAB), name: "secret-project", repositories: ["acme/secret-repository"] }];
  const world: World = { teams: [acme, lab], projects: [mine, hidden] };
  await open(page, world, "/projects");
  await expect(rows(page)).toHaveCount(2);
  // 席があった間に端末へ残した写しからも出さない
  world.teams = [acme];
  await page.reload();
  await expect(rows(page)).toHaveCount(1);
  await expect(page.locator("body")).not.toContainText("secret-");
  expect(await teamIds(page)).toEqual([ACME]);

  const shown: string[] = [];
  for (const id of [hidden.project_id, NOWHERE]) {
    await page.goto(`/p/${id}/settings`);
    await expect(projectsPane(page).locator('[data-state="notFound"]')).toContainText("見つからないか、見る権限がありません");
    await expect(projectsPane(page).locator("[data-section]")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("secret-");
    // 次に必要な対応と件数は、所有PC の一覧が届いてから出る。届く前の文と比べない
    await expect(projectsPane(page).locator('[data-part="next"]')).toContainText("PC の動作環境に対応が必要です");
    shown.push((await projectsPane(page).innerText()).replaceAll(id, "<ID>"));
  }
  expect(shown[0]).toBe(shown[1]);
});
