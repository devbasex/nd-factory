import diffsDoc from "@nd-factory/contracts/generated/dummy/consultation_diffs.list.json" with { type: "json" };
import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json" with { type: "json" };
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json" with { type: "json" };
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { type LocalWorld, humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signInSaved, stubNetwork, USER_ID } from "./support/network.ts";

// テーマの画面の「既存のプロジェクトへ伝える」（#821。docs/nd-factory/detail/work-repository.md の「既存のプロジェクトへ伝える」）。
// 値は生成した見本と作り物。送信先は見本の 2 つ目のプロジェクトの acme/api。3 つの幅の枠（360px・768px・1280px）で打つ

test.use({ serviceWorkers: "allow" });

const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const DESTINATION = "prj_01935b4e-7c2a-7d10-8f3e-00000000a012";
const DETAIL = themesGetDoc.normal[0]!.item;
const DIFF = diffsDoc.normal[0]!.items[0]!;
const SESSION = DIFF.session_id;

async function openTheme(page: Page, isPrivate: boolean): Promise<LocalWorld> {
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
      // 枠が読む、見えるチームとプロジェクトとリポジトリ。ndf-home のリポジトリのプロジェクトは送信先に出ない
      "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
      "projects.list": listOf([
        { project_id: PROJECT, team_id: TEAM, name: "ndf-home", shared_document_repository: null },
        { project_id: DESTINATION, team_id: TEAM, name: "acme-api", shared_document_repository: null },
      ]),
      "repositories.list": (item: Record<string, unknown>) =>
        listOf([{ project_id: PROJECT, github_repo: DETAIL.repository }, { project_id: DESTINATION, github_repo: "acme/api" }].filter((r) => r.project_id === item["project_id"]).map((r, k) => ({ repo_id: `repo_01935b4e-7c2a-7d10-8f3e-00000000a1${k}${r.project_id.slice(-1)}`, ...r, primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }))),
      "session_containers.list": listOf([container]),
      "repositories.get": { ok: true, item: { project_id: DESTINATION, repository: "acme/api", private: isPrivate } },
      "consultations.hand": { ok: true, item: { session_id: SESSION, state: "running" } },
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

const hand = (page: Page) => page.locator('[data-part="hand"]');

async function write(page: Page, title: string, body: string): Promise<void> {
  await hand(page).getByLabel("送信先").selectOption({ label: "acme-api — acme/api" });
  await hand(page).locator('[data-part="hand-issue"] input').fill(title);
  await hand(page).locator('[data-part="hand-issue"] textarea').fill(body);
}

test("送信先が公開なら「だれでも読めます」と出し、private なら出さない", async ({ page }) => {
  await openTheme(page, false);
  await hand(page).getByLabel("送信先").selectOption({ label: "acme-api — acme/api" });
  await expect(hand(page).locator('[data-part="hand-public"]')).toHaveText("このリポジトリは公開されています。だれでも読めます");
  await expect(hand(page).locator('[data-part="hand-readers"]')).toContainText("GitHub でこのリポジトリを読める人");
});

test("private の送信先では「だれでも読めます」と出さない", async ({ page }) => {
  await openTheme(page, true);
  await hand(page).getByLabel("送信先").selectOption({ label: "acme-api — acme/api" });
  await expect(hand(page).locator('[data-part="hand-readers"]')).toBeVisible();
  await expect(hand(page).locator('[data-part="hand-public"]')).toHaveCount(0);
});

test("金額・割合・メールアドレス・敬称の付いた名前を並べて見せ、人が読んで印を付けたら、読んだ文のまま渡す", async ({ page }) => {
  const world = await openTheme(page, true);
  const body = "山田さんの案で、120万円の費用を 3割 減らす。連絡は ops@example.com へ。\n";
  await write(page, "請求の問い合わせの返事を下書きする", body);
  const review = hand(page).locator('[data-part="hand-review"]');
  for (const kind of ["amount", "ratio", "email", "honorific"]) await expect(review.locator(`[data-finding="${kind}"]`).first()).toBeVisible();
  const send = hand(page).getByRole("button", { name: "Issue にする" });
  await expect(send).toBeDisabled();
  await hand(page).getByLabel("人に見せてはいけないことが無いか、読みました").check();
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => world.calls.filter((c) => c.name === "consultations.hand").length).toBe(1);
  expect(world.calls.find((c) => c.name === "consultations.hand")!.item).toMatchObject({ project_id: DESTINATION, repository: "acme/api", private: true, texts: { issues: [{ title: "請求の問い合わせの返事を下書きする", body }], mvv: null } });
});

test("ndf-home のリポジトリの名前やテーマのパスがあると、消すまで渡せない", async ({ page }) => {
  const world = await openTheme(page, true);
  await write(page, "請求の問い合わせ", `前の話は ${DETAIL.repository} の ${DETAIL.path} にある`);
  await expect(hand(page).locator('[data-part="hand-blocked"]')).toContainText("ndf-home のリポジトリの名前");
  await hand(page).getByLabel("人に見せてはいけないことが無いか、読みました").check();
  await expect(hand(page).getByRole("button", { name: "Issue にする" })).toBeDisabled();
  expect(world.calls.some((c) => c.name === "consultations.hand")).toBe(false);
});
