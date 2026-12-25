import { expect, type Page, test } from "@playwright/test";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { openProjectList } from "./support/projects-page.ts";

// 設定の「プロジェクト」。R27 の一覧と、R28 の 1 つのプロジェクトの設定（docs/nd-factory/project-settings.md の「一覧」。#2316）

const idOf = (kind: string, n: number) => `${kind}_01935b4e-7c2a-7d10-8f3e-${n.toString(16).padStart(12, "0")}`;
const [ACME, LAB, HOME, OTHER] = [1, 2, 3, 4].map((n) => idOf("team", n)) as [string, string, string, string];
const NOWHERE = idOf("prj", 999);

type Team = { team_id: string; name: string; my_role: "owner" | "member"; solo?: true };
type Project = { project_id: string; team_id: string; name: string; repositories: string[] };
type Transfer = { transfer_id: string; project: Project; from: string; to: string };
// 作り物のサーバー。teams は本人の席のあるチームで、返すプロジェクトは API と同じく席のあるチームのものだけにする
type World = { teams: Team[]; projects: Project[]; transfers: Transfer[] };

const projectOf = (n: number, team_id: string, repositories = [`acme/repo-${n}`]): Project => ({ project_id: idOf("prj", n), team_id, name: `project-${n}`, repositories });
const acme: Team = { team_id: ACME, name: "acme", my_role: "owner" };
const lab: Team = { team_id: LAB, name: "acme-lab", my_role: "member" };
const home: Team = { team_id: HOME, name: "acme-home", my_role: "owner", solo: true };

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
    "project_transfers.list": (item) =>
      listOf(
        world.transfers
          .filter((r) => r.to === item["team_id"])
          .map(({ transfer_id, project, from, to }) => ({ transfer_id, project_id: project.project_id, project_name: project.name, from_team_id: OTHER, from_team_name: from, to_team_id: to, state: "waiting", version: 2, created_at: "2026-01-02T00:00:00.000Z" })),
      ),
    "teams.get": (item) => {
      const found = world.teams.find((team) => team.team_id === item["team_id"]);
      return found === undefined ? gone : { ok: true, item: { team_id: found.team_id, name: found.name, version: 1, created_at: "2026-01-01T00:00:00.000Z", ...(found.solo === true ? { solo: true } : {}) } };
    },
    "seats.list": () => listOf([]),
    "invitations.list": () => listOf([]),
    "github_installations.list": () => listOf([]),
    "project_transfers.accept": (item) => {
      const accepted = world.transfers.find((r) => r.transfer_id === item["transfer_id"])!;
      world.transfers = world.transfers.filter((r) => r !== accepted);
      world.projects.push({ ...accepted.project, team_id: accepted.to });
      return { ok: true, item: { transfer_id: accepted.transfer_id, project_id: accepted.project.project_id } };
    },
    "secrets.list": () => listOf([]),
    "session_containers.list": () => listOf([]),
  };
  const rec = await stubNetwork(page, {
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
  return { transfersReadFor: () => rec.api.filter((r) => r.url().endsWith("/project_transfers/list")).flatMap((r) => (r.postDataJSON() as { team_id: string }[]).map((item) => item.team_id)) };
}

const settings = (page: Page) => page.locator('main [data-settings="projects"]');
const groups = (page: Page) => settings(page).locator("[data-team]");
const group = (page: Page, teamId: string) => settings(page).locator(`[data-team="${teamId}"]`);
const rows = (page: Page) => settings(page).locator("li[data-project]");
const pathOf = (page: Page) => new URL(page.url()).pathname + new URL(page.url()).search;
const teamIds = (page: Page) => groups(page).evaluateAll((all) => all.map((el) => el.getAttribute("data-team")));

async function fits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await overflowingLabels(page)).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);
}

test("0 件なら、オーナーには作成の欄を開いて出し、キャンセルで閉じると一覧と作成のリンクになる", async ({ page }) => {
  await open(page, { teams: [acme], projects: [], transfers: [] }, "/projects");
  await expect(settings(page).getByRole("heading", { name: "プロジェクトを作成", exact: true })).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
  await fits(page);
  await settings(page).locator(".nd-pane-actions").getByRole("button").last().click();
  await expect(group(page, ACME)).toContainText("このチームのプロジェクトはありません");
  expect(pathOf(page)).toBe("/projects");
  await group(page, ACME).getByRole("link", { name: "プロジェクトを作成", exact: true }).click();
  expect(pathOf(page)).toBe(`/projects?team=${ACME}&new=1`);
  await expect(settings(page).getByRole("heading", { name: "プロジェクトを作成", exact: true })).toBeFocused();
});

test("0 件でオーナーのチームが無ければ、作成の欄を出さず、作成できるのはオーナーだと書く", async ({ page }) => {
  const { transfersReadFor } = await open(page, { teams: [lab], projects: [], transfers: [] }, "/projects");
  await expect(settings(page).locator('[data-part="owner-creates"]')).toHaveText("プロジェクトを作成できるのは、チームのオーナーだけです");
  await expect(settings(page).getByRole("link", { name: "プロジェクトを作成", exact: true })).toHaveCount(0);
  await expect(settings(page).locator(".nd-pane-actions")).toHaveCount(0);
  // 受け入れ待ちの移管は、オーナーのチームについてだけ読む
  expect(transfersReadFor()).toEqual([]);
  await fits(page);
});

test("1 件でも /projects は一覧を出し、名前・メインのリポジトリ・サブの数から設定を開いて、開いた行へ戻る", async ({ page }) => {
  const only = projectOf(1, ACME, ["acme/web", "acme/ui", "acme/docs"]);
  await open(page, { teams: [acme], projects: [only], transfers: [] }, "/projects");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText("project-1");
  await expect(rows(page)).toContainText("acme/web ・ サブ 2 件");
  await expect(group(page, ACME).getByRole("heading")).toHaveText("acme オーナー");
  await expect(settings(page).locator('[data-part="project-filter"]')).toHaveCount(0);
  await fits(page);

  await rows(page).getByRole("link").click();
  expect(pathOf(page)).toBe(`/p/${only.project_id}/settings`);
  await expect(settings(page).getByRole("heading", { name: "project-1", exact: true })).toBeFocused();
  await expect(settings(page).locator('[data-item="danger"]')).toBeVisible();
  // 項目を開け閉めしても、戻る先は変わらない
  await settings(page).locator('[data-item="repositories"] .nd-settings-head').click();
  await expect(settings(page).locator('[data-section="repositories"] [data-repository]')).toHaveCount(3);
  expect(pathOf(page)).toBe(`/p/${only.project_id}/settings?item=repositories`);
  await fits(page);
  await settings(page).locator('[data-part="back-to-list"]').click();
  await expect(rows(page).getByRole("link")).toBeFocused();
  expect(pathOf(page)).toBe("/projects");

  // URL から直に開いたときは、割り当て先のチームを先頭にした一覧へ戻る
  await page.goto(`/p/${only.project_id}/settings`);
  await expect(settings(page).getByRole("heading", { name: "project-1", exact: true })).toBeVisible();
  await settings(page).locator('[data-part="back-to-list"]').click();
  expect(pathOf(page)).toBe(`/projects?team=${ACME}`);
});

test("20 件をチームごとに分け、?team= のチームを先頭に、1 人だけのチームを最後に並べ、名前とリポジトリの名前で絞れる", async ({ page }) => {
  const projects = [...Array.from({ length: 12 }, (_, i) => projectOf(i + 1, ACME)), ...Array.from({ length: 7 }, (_, i) => projectOf(i + 13, LAB)), projectOf(20, HOME, ["acme/ndf-home"])];
  await open(page, { teams: [home, acme, lab], projects, transfers: [] }, `/projects?team=${LAB}`);
  await expect(rows(page)).toHaveCount(20);
  expect(await teamIds(page)).toEqual([LAB, ACME, HOME]);
  await expect(group(page, LAB).getByRole("heading")).toHaveText("acme-lab メンバー");
  await expect(group(page, LAB).locator("li[data-project]")).toHaveCount(7);
  await expect(group(page, LAB).getByRole("link", { name: "プロジェクトを作成", exact: true })).toHaveCount(0);
  await fits(page);

  const filter = settings(page).getByRole("searchbox", { name: "プロジェクトとリポジトリの名前で絞り込む" });
  await filter.fill("ndf-home");
  await expect(rows(page)).toHaveCount(1);
  expect(await teamIds(page)).toEqual([HOME]);
  await filter.fill("project-13");
  await expect(rows(page)).toHaveText(/project-13/);
  await filter.fill("無い名前");
  await expect(settings(page).getByText("当てはまるプロジェクトはありません")).toBeVisible();
});

test("受け入れ待ちの移管を先頭に出し、受け入れると一覧に加わる", async ({ page }) => {
  const incoming = { transfer_id: idOf("trf", 1), project: projectOf(2, OTHER), from: "acme-partner", to: ACME };
  const world: World = { teams: [acme, lab], projects: [projectOf(1, ACME)], transfers: [incoming] };
  const { transfersReadFor } = await open(page, world, "/projects");
  const waiting = settings(page).locator(`[data-transfers="${ACME}"]`);
  await expect(waiting.getByRole("heading")).toHaveText("移管の受け入れ待ち（acme）");
  await expect(waiting).toContainText("project-2");
  await expect(waiting).toContainText("移管元: acme-partner");
  expect((await waiting.boundingBox())!.y).toBeLessThan((await groups(page).first().boundingBox())!.y);
  await expect(rows(page)).toHaveCount(1);
  expect(new Set(transfersReadFor())).toEqual(new Set([ACME]));
  await fits(page);

  await waiting.getByRole("button", { name: "受け入れる", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "受け入れる", exact: true }).click();
  await expect(waiting).toContainText("移管を受け入れました");
  await expect(waiting.locator("[data-transfer]")).toHaveCount(0);
  await expect(group(page, ACME).locator("li[data-project]")).toHaveCount(2);
});

// 検証環境の確かめ（verify/project-list.verify.ts）も、同じ openProjectList で開く
for (const [scene, count, waiting] of [["0 件", 0, 0], ["1 件", 1, 0], ["20 件", 20, 0], ["受け入れ待ち", 1, 1], ["0 件で受け入れ待ち", 0, 1]] as const) {
  test(`${scene}でも、チームの一覧を新しい URL で開き、作成のリンクを出す（#2322）`, async ({ page }) => {
    const projects = Array.from({ length: count }, (_, i) => projectOf(i + 1, ACME));
    const transfers = waiting === 0 ? [] : [{ transfer_id: idOf("trf", 1), project: projectOf(99, OTHER), from: "acme-partner", to: ACME }];
    await open(page, { teams: [acme], projects, transfers }, "/projects");
    const list = await openProjectList(page, ACME);
    await expect(list.locator("li[data-project]")).toHaveCount(count);
    await expect(settings(page).locator("[data-transfer]")).toHaveCount(waiting);
    await expect(list.locator(`[data-opens="new-${ACME}"]`)).toBeVisible();
    expect(pathOf(page)).toBe(`/projects?team=${ACME}`);
  });
}

test("席を失ったチームのプロジェクトは一覧に出ず、URL を開くと無いものと同じに出る（Value 9）", async ({ page }) => {
  const [mine, hidden] = [projectOf(1, ACME), { ...projectOf(2, LAB), name: "secret-project", repositories: ["acme/secret-repository"] }];
  const world: World = { teams: [acme, lab], projects: [mine, hidden], transfers: [] };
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
    await expect(settings(page).locator('[data-state="notFound"]')).toContainText("見つからないか、見る権限がありません");
    await expect(settings(page).locator("[data-section]")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("secret-");
    // 次に必要な対応と件数は、所有PC の一覧が届いてから出る。届く前の文と比べない
    await expect(settings(page).locator('[data-part="next"]')).toContainText("PC の動作環境に対応が必要です");
    shown.push((await settings(page).innerText()).replaceAll(id, "<ID>"));
  }
  expect(shown[0]).toBe(shown[1]);
});

test("メンバーには、プロジェクトの設定に操作を出さない", async ({ page }) => {
  const project = projectOf(1, LAB);
  await open(page, { teams: [acme, lab], projects: [project], transfers: [] }, `/p/${project.project_id}/settings`);
  await expect(settings(page).locator('[data-section="repositories"] [data-repository]')).toHaveCount(1);
  await expect(settings(page).locator('[data-part="quick"], [data-part="need"]')).toHaveCount(0);
  await expect(settings(page).locator("[data-section]").locator("button, select, input, textarea")).toHaveCount(0);
  await expect(settings(page).locator('[data-section="danger"]')).toHaveCount(0);
});

test("一覧から作成すると、作ったプロジェクトの設定を URL を持つページで開き、「戻る」で一覧へ戻る", async ({ page }) => {
  const DUMMY = "http://localhost:4174";
  await page.goto(`${DUMMY}/projects`);
  await group(page, "team_01935b4e-7c2a-7d10-8f3e-00000000a001").getByRole("link", { name: "プロジェクトを作成", exact: true }).click();
  await settings(page).getByLabel("名前", { exact: true }).fill("acme-new");
  // 書きかけをキャンセルしても、「入力に戻る」で同じ入力のまま開き直せる
  await settings(page).getByRole("button", { name: "キャンセル", exact: true }).click();
  await settings(page).locator('[data-part="kept"]').getByRole("button", { name: "入力に戻る", exact: true }).click();
  await expect(settings(page).getByLabel("名前", { exact: true })).toHaveValue("acme-new");
  await settings(page).locator('[data-candidate="acme/ui"] input[type="radio"]').check();
  await settings(page).getByRole("button", { name: "作成", exact: true }).click();
  await expect(page).toHaveURL(/\/p\/prj_[^/]+\/settings$/);
  await expect(settings(page).locator("[data-created]")).toHaveText("プロジェクトを作成しました");
  await page.goBack();
  await expect(groups(page).first()).toBeVisible();
  expect(pathOf(page)).toBe("/projects");
});

const projectsTab = (page: Page) => page.locator('main .nd-settings-tabs [data-tab="projects"]');
const incomingTo = (to: string): Transfer => ({ transfer_id: idOf("trf", 1), project: projectOf(9, OTHER), from: "acme-partner", to });

test("区分「プロジェクト」とアカウントのメニューの「プロジェクト」は、1 件だけなら（ndf-home がほかにあっても）一覧を飛ばしてその設定を開く（#2323）", async ({ page }) => {
  const only = projectOf(1, ACME);
  await open(page, { teams: [acme, home], projects: [only, projectOf(2, HOME, ["acme/ndf-home"])], transfers: [] }, "/me");
  const to = `/p/${only.project_id}/settings`;
  await expect(projectsTab(page)).toHaveAttribute("href", to);
  // 区分は「チーム」のすぐ前に並ぶ
  expect(await page.locator("main .nd-settings-tabs [data-tab]").evaluateAll((all) => all.map((a) => a.getAttribute("data-tab")))).toEqual(["me", "machines", "projects", "team", "ndf"]);
  await fits(page);
  await projectsTab(page).click();
  await expect(settings(page).getByRole("heading", { name: "project-1", exact: true })).toBeVisible();
  expect(pathOf(page)).toBe(to);
  await expect(projectsTab(page)).toHaveAttribute("aria-current", "page");
  // 設定からは一覧へ戻れる
  await settings(page).locator('[data-part="back-to-list"]').click();
  await expect(rows(page)).toHaveCount(2);

  await page.goto("/me");
  const account = page.locator(".nd-account:visible");
  await account.locator(":scope > .nd-menu-button").click();
  const link = account.locator('[data-account="projects"]');
  await expect(link).toHaveText("プロジェクト");
  await expect(link).toHaveAttribute("href", to);
  expect(await account.locator("li > a[data-account]").evaluateAll((all) => all.map((a) => a.getAttribute("data-account")).slice(-2))).toEqual(["projects", "team"]);
  await link.click();
  await expect(settings(page).getByRole("heading", { name: "project-1", exact: true })).toBeVisible();
  expect(pathOf(page)).toBe(to);
});

test("移管の受け入れ待ちがあれば、1 件でも一覧を開く（#2323）", async ({ page }) => {
  const world: World = { teams: [acme], projects: [projectOf(1, ACME)], transfers: [incomingTo(ACME)] };
  const { transfersReadFor } = await open(page, world, "/me");
  await expect.poll(transfersReadFor).toEqual([ACME]);
  await expect(projectsTab(page)).toHaveAttribute("href", "/projects");
  await projectsTab(page).click();
  await expect(settings(page).locator("[data-transfer]")).toHaveCount(1);
  expect(pathOf(page)).toBe("/projects");
});

test("席の無いチームのプロジェクトは件数に入らず、「チーム」にも行き先にも出ない（Value 9。#2323）", async ({ page }) => {
  const [mine, hidden] = [projectOf(1, ACME), { ...projectOf(2, LAB), name: "secret-project" }];
  const world: World = { teams: [acme, lab], projects: [mine, hidden], transfers: [] };
  const count = page.locator('main [data-item="projects"] .nd-settings-name small');
  await open(page, world, `/t/${ACME}`);
  await expect(count).toHaveText("1 件");
  await expect(projectsTab(page)).toHaveAttribute("href", "/projects");
  world.teams = [acme];
  await page.reload();
  await expect(count).toHaveText("1 件");
  // 見えるプロジェクトが 1 件になったので、一覧を飛ばす
  await expect(projectsTab(page)).toHaveAttribute("href", `/p/${mine.project_id}/settings`);
  await expect(page.locator("body")).not.toContainText("secret-");
});

test("「チーム」のプロジェクトには、件数・受け入れ待ちの数・一覧へのリンクだけが残り、チームの削除を止めている名前は出る（#2323）", async ({ page }) => {
  await open(page, { teams: [acme, lab], projects: [projectOf(1, ACME), projectOf(2, ACME), projectOf(3, LAB)], transfers: [incomingTo(ACME)] }, `/t/${ACME}?item=delete`);
  const row = page.locator('main [data-item="projects"]');
  await expect(row.locator(".nd-settings-name small")).toHaveText("2 件 ・ 受け入れ待ち 1 件");
  await expect(row).toHaveText(/プロジェクト2 件 ・ 受け入れ待ち 1 件プロジェクトの一覧を開く$/);
  await expect(row.locator("button, [data-project], [data-transfer], .nd-settings-body")).toHaveCount(0);
  await expect(page.locator('main [data-part="delete-blocked"]')).toContainText("project-1 ・ project-2 を");
  await fits(page);
  await row.getByRole("link", { name: "プロジェクトの一覧を開く", exact: true }).click();
  await expect(groups(page).first()).toHaveAttribute("data-team", ACME);
  expect(pathOf(page)).toBe(`/projects?team=${ACME}`);
});

test("「チーム」の中にあったプロジェクトの前の URL は、履歴を置き換えて移り、?notice= を残し、プロジェクトの一覧を待たない（#2323）", async ({ page }) => {
  const project = projectOf(1, ACME);
  await open(page, { teams: [acme], projects: [project], transfers: [] }, "/me");
  // 枠の一覧が返らなくても移る
  await page.route("**/projects/list", () => {});
  for (const [old, to] of [
    [`/t/${ACME}?item=projects`, `/projects?team=${ACME}`],
    [`/t/${ACME}?item=projects&project=${project.project_id}`, `/p/${project.project_id}/settings`],
    [`/t/${ACME}?item=projects&new=1`, `/projects?team=${ACME}&new=1`],
    [`/t/${ACME}/projects/new`, `/projects?team=${ACME}&new=1`],
    [`/t/${ACME}?item=projects&project=${project.project_id}&notice=ntc_1`, `/p/${project.project_id}/settings?notice=ntc_1`],
  ] as const) {
    await page.goto(old);
    await expect.poll(() => pathOf(page), old).toBe(to);
    await page.goBack();
    await expect.poll(() => pathOf(page), old).toBe("/me");
  }
});
