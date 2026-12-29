import backupDoc from "@nd-factory/contracts/generated/dummy/settings_backups.get.json" with { type: "json" };
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json" with { type: "json" };
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { type LocalWorld, listOf, newWorld, serveLocal } from "./support/local-server.ts";
import { signIn, stubNetwork, USER_ID } from "./support/network.ts";

// ndf-home の設定（R14）の、GitHub との行き来（#1595・#2136。docs/nd-factory/mission-work.md の「専用のリポジトリ」）。別のウィンドウを開いて閉じる動きと、
// 元のタブに戻ったときに GitHub の認可のページを通って戻る動きは、本物のブラウザーでしか確かめられない。
// セットアップの入口・登録の解除・変更した後の一覧・控えの取り込みは単体テスト（apps/web/test/mission-app.test.tsx・work-screens.test.tsx）が確かめる

const SOLO = "team_01935b4e-7c2a-7d10-8f3e-00000000a0f1";
const created = (name: string) => `https://github.com/new?name=${name}&visibility=private&owner=%40me`;

const FLOW = "01935b4e-7c2a-7d10-8f3e-00000000a402";
const RELATED = { repository_id: 2001, name: "example-user/dotfiles" };

/**
 * GitHub の代わり。作成・App の許可・認可のページを、別のウィンドウにも元のタブにも返す。installed は App がもう入っているか。
 * 入っていなければ、許可の後に戻り先へ返す。入っていれば設定のページを出すだけで、GitHub と同じく戻さない。
 * allow は、作成したリポジトリを App の許可に足す。linked は、チームがもう結んでいるリポジトリの ID
 */
async function fakeGithub(page: Page, world: LocalWorld, { installed, linked = [] }: { installed: boolean; linked?: number[] }) {
  const github = { installed, repositories: [RELATED], linked: [...linked] };
  const html = (body: string) => ({ status: 200, contentType: "text/html", body });
  const back = (extra = "") => `${new URL(page.url()).origin}/github/return?code=acme-code&state=${FLOW}${extra}`;
  await page.context().route("https://github.com/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/login/oauth/authorize") return route.fulfill({ status: 302, headers: { location: back() } });
    if (pathname.startsWith("/apps/") && !github.installed) return route.fulfill(html(`<a href="${back("&installation_id=1001&setup_action=install")}">Install</a>`));
    return route.fulfill(html("<title>作り物の GitHub</title>"));
  });
  // 戻り先を開いた別のウィンドウにも、フロントの設定の値を返す
  const config = await page.evaluate(async () => (await fetch("/config.json")).json() as Promise<unknown>);
  await page.context().route("**/config.json", (route) => route.fulfill({ json: config }));
  const listed = () => github.repositories.filter((r) => github.linked.includes(r.repository_id)).map((r) => r.name);
  Object.assign(world.replies, {
    "github_installations.start": { ok: true, item: { state: FLOW, install_url: `https://github.com/apps/acme-nd-factory/installations/new?state=${FLOW}`, authorize_url: `https://github.com/login/oauth/authorize?state=${FLOW}` } },
    "github_installations.verify": () => ({
      ok: true,
      item: { state: FLOW, installations: [{ installation_id: 1001, account: "example-user", linked: github.linked.length > 0, selection: "selected", repositories: github.repositories.map((r) => ({ ...r, linked: github.linked.includes(r.repository_id), elsewhere: false, uses: [] })) }] },
    }),
    "github_installations.link": (item: Record<string, unknown>) => {
      github.linked = item["repository_ids"] as number[];
      return { ok: true, item: { team_id: SOLO, installation_id: 1001 } };
    },
    "github_installations.list": () => listOf(github.linked.length === 0 ? [] : [{ installation_id: 1001, team_id: SOLO, account: "example-user", state: "active", repositories: listed(), private_repositories: listed(), readers: 1 }]),
  });
  return {
    allow: (name: string) => {
      github.installed = true;
      github.repositories = [...github.repositories, { repository_id: 2002, name: `example-user/${name}` }];
    },
  };
}

// 押すと開く別のウィンドウ
async function opens(page: Page, press: () => Promise<void>): Promise<Page> {
  const [away] = await Promise.all([page.waitForEvent("popup"), press()]);
  return away;
}

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("GitHub で作成した後、ndf-home の設定から離れずに登録まで終える（App がまだ入っていない）", async ({ page }) => {
  // ndf-home のリポジトリをまだ登録していない（work_project_id が無い）
  const world = newWorld({
    replies: {
      "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID } },
      "github_installations.list": listOf([]),
      "teams.list": listOf([]),
      "ndf_homes.list": listOf([]),
    },
  });
  await serveLocal(page, world);
  await signIn(page, "/me?item=work");
  await expect(page.locator('[data-section="work-register"]')).toBeVisible();
  const user = usersGetDoc.normal[0]!.item;
  const project = "prj_01935b4e-7c2a-7d10-8f3e-00000000a0f2";
  world.replies["teams.create"] = () => {
    world.replies["teams.list"] = listOf([{ team_id: SOLO, name: "ndf-home", my_role: "owner", solo: true }]);
    return { ok: true, item: { team_id: SOLO } };
  };
  world.replies["work_repositories.create"] = () => {
    world.replies["users.get"] = { ok: true, item: { ...user, user_id: USER_ID, work_project_id: project } };
    return { ok: true, item: { project_id: project, team_id: SOLO } };
  };
  const github = await fakeGithub(page, world, { installed: false });
  const register = page.locator('[data-section="work-register"]');

  // 1. 作成の入口は 1 つだけで、別のウィンドウで開く
  await expect(register.getByRole("button", { name: /GitHub で作成/ })).toHaveCount(1);
  await expect(register.locator('a[href*="github.com/new"]')).toHaveCount(0);
  const making = await opens(page, () => register.getByRole("button", { name: "GitHub で作成" }).click());
  expect(making.url()).toBe(created("ndf-home"));
  await making.close();

  // 2. 許可のページも別のウィンドウで開く
  const allow = register.getByRole("button", { name: "作成したリポジトリを使えるようにする" });
  await expect(allow).toBeVisible();
  await expect(register.getByRole("button", { name: /GitHub で作成/ })).toHaveCount(1);
  await expect(register.locator('a[href*="github.com/new"], a[href^="/t/"]')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  const allowing = await opens(page, () => allow.click());
  await allowing.waitForURL(/github\.com\/apps\//);
  github.allow("ndf-home");
  // 戻り先に着いたウィンドウは、自分で閉じる
  await Promise.all([allowing.waitForEvent("close"), allowing.getByRole("link", { name: "Install" }).click()]);
  // 本物のブラウザーでは、別のウィンドウを閉じると元のタブがフォーカスを受ける
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));

  // 3. 押さずに一覧が新しくなり、作成したものだけが結ばれて、選ばれている
  await expect(register.getByRole("radio", { name: "example-user/ndf-home" })).toBeChecked({ timeout: 15_000 });
  await expect(page).toHaveURL(/\/me\?item=work$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(world.calls.filter((c) => c.name === "github_installations.link").map((c) => c.item["repository_ids"])).toEqual([[2002]]);
  await register.getByRole("button", { name: "登録する" }).click();
  await expect(page.locator('[data-section="work-now"]')).toBeVisible();
  expect(world.calls.filter((c) => c.name === "work_repositories.create").map((c) => c.item)).toEqual([expect.objectContaining({ team_id: SOLO, github_repo: "example-user/ndf-home" })]);
});

test("別のリポジトリへの変更でも、設定から離れずに終える。GitHub の許可に足さずに戻っても、同じ所からやり直せる。390 px でも横にはみ出さない", async ({ page }) => {
  const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
  await page.setViewportSize({ width: 390, height: 844 });
  const world = newWorld({
    replies: {
      "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, work_project_id: PROJECT } },
      "teams.list": listOf([{ team_id: SOLO, name: "ndf-home", my_role: "owner", solo: true }]),
      "projects.list": listOf([{ project_id: PROJECT, team_id: SOLO, name: "notes", shared_document_repository: null }]),
      "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/notes", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["."] }]),
      "secrets.list": listOf([]),
      "themes.list": themesListDoc.normal[0],
      "session_containers.list": listOf([]),
      "ndf_homes.list": listOf([{ github_repo: "acme/notes", mark: "current", empty: false, private: true }]),
      "settings_backups.get": { ok: true, item: { ...backupDoc.normal[0]!.item, project_id: PROJECT, backup: { state: "stopped", written_at: "2026-01-02T03:04:00.000Z" } } },
      "setting_plans.list": listOf([]),
      "notification_targets.list": listOf([]),
      "work_repositories.update": { ok: true, item: { project_id: PROJECT, new_repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a022" } },
    },
  });
  await serveLocal(page, world);
  await signIn(page, "/me?item=work");
  const noOverflow = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  // 止まった控えの差分を開いた形も、同じページで測る
  await page.locator('[data-section="work-backup"]').getByRole("button", { name: "取り込む", exact: true }).click();
  await expect(page.locator("[data-difference]")).toHaveCount(4);
  await noOverflow();

  const github = await fakeGithub(page, world, { installed: true, linked: [RELATED.repository_id] });
  await page.locator('[data-section="work-now"]').getByRole("button", { name: "別のリポジトリに変更" }).click();
  const change = page.locator('[data-part="home-change"]');
  await (await opens(page, () => change.getByRole("button", { name: "GitHub で作成" }).click())).close();
  // GitHub の設定のページは戻り先へ返さないので、閉じて元のタブに戻る
  const visit = async () => {
    const away = await opens(page, () => change.getByRole("button", { name: "作成したリポジトリを使えるようにする" }).click());
    await away.waitForURL(/github\.com\/apps\//);
    await away.close();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  };
  await visit();
  await expect(change).toContainText("ndf-home は、まだ GitHub App で使えるようになっていません", { timeout: 15_000 });
  github.allow("ndf-home");
  await visit();
  // 読み直した後も、変更の欄が開いたまま続く
  await expect(change.getByRole("radio", { name: "example-user/ndf-home" })).toBeChecked({ timeout: 15_000 });
  await noOverflow();
  // もう結んでいるものは、外さない
  const sent = (name: string) => world.calls.filter((c) => c.name === name).map((c) => c.item);
  expect(sent("github_installations.link").map((item) => item["repository_ids"])).toEqual([[RELATED.repository_id, 2002]]);
  await change.getByRole("button", { name: "このリポジトリに変更" }).click();
  await expect.poll(() => sent("work_repositories.update").map((item) => item["github_repo"])).toEqual(["example-user/ndf-home"]);
});
