import containersDoc from "@nd-factory/contracts/generated/dummy/session_containers.list.json" with { type: "json" };
import backupDoc from "@nd-factory/contracts/generated/dummy/settings_backups.get.json" with { type: "json" };
import plansDoc from "@nd-factory/contracts/generated/dummy/setting_plans.list.json" with { type: "json" };
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json" with { type: "json" };
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { firstSetupWorld } from "./support/first-setup.ts";
import { type LocalWorld, listOf, newWorld, serveLocal } from "./support/local-server.ts";
import { signIn, stubNetwork, USER_ID } from "./support/network.ts";

// ndf-home を作る・つなぐ・別のリポジトリに変更する・登録を解除する（#1595・#2126・#2136。docs/nd-factory/mission-work.md の「専用のリポジトリ」）。セットアップ（R18）と設定の「ndf-home」（R14）の両方から、
// GitHub の新しいリポジトリのページを名前・private・本人のアカウントを埋めて開ける。印のある ndf-home は新しく作らずにつなぎ、
// 印の無い同じ名前のリポジトリにはつながず、空いている名前で作る

const SOLO = "team_01935b4e-7c2a-7d10-8f3e-00000000a0f1";
const created = (name: string) => `https://github.com/new?name=${name}&visibility=private&owner=%40me`;

// 押して開いた外のページの URL を、タブを開かずに記録する
async function recordOpened(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const opened: string[] = [];
    Object.assign(window, { ndOpened: opened });
    window.open = (url?: string | URL) => (opened.push(String(url)), null);
  });
  return () => page.evaluate(() => (window as unknown as { ndOpened: string[] }).ndOpened);
}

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

test.describe("セットアップ", () => {
  const step = (page: Page) => page.locator('[data-setup-step="home"]');

  test("チームの次に「ndf-home を作成」があり、名前 ndf-home を埋めた GitHub のページを開くと済む", async ({ page }) => {
    const opened = await recordOpened(page);
    const world = await firstSetupWorld(page);
    await serveLocal(page, world);
    await signIn(page, "/");
    await expect(page).toHaveURL(/\/setup$/);
    await expect(page.locator("[data-setup-step]")).toHaveCount(6);
    await expect(page.locator("[data-setup-step]").nth(1)).toHaveAttribute("data-setup-step", "home");
    await expect(step(page)).toHaveAttribute("data-step-state", "open");
    // ほかのステップを待たせない
    await expect(page.locator('[data-setup-step="machine"]')).toHaveAttribute("data-step-state", "open");

    await expect(step(page).getByLabel("リポジトリの名前")).toHaveValue("ndf-home");
    await step(page).getByRole("button", { name: "GitHub で作成" }).click();
    await expect.poll(opened).toEqual([created("ndf-home")]);
    await expect(step(page)).toHaveAttribute("data-step-state", "done");
    // 外のリンクの確認は出さない（行き先の決まった GitHub のページ）
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("「あとで作成」で飛ばせ、開き直しても済んだままになる", async ({ page }) => {
    const opened = await recordOpened(page);
    const world = await firstSetupWorld(page);
    await serveLocal(page, world);
    await signIn(page, "/");
    await step(page).getByRole("button", { name: "あとで作成" }).click();
    await expect(step(page)).toHaveAttribute("data-step-state", "done");
    await page.reload();
    await expect(step(page)).toHaveAttribute("data-step-state", "done");
    expect(await opened()).toEqual([]);
  });

  test("前の ndf-home をつないで、続けて控えとの差分を選べる（#2192）", async ({ page }) => {
    const world = await firstSetupWorld(page);
    const user = usersGetDoc.normal[0]!.item;
    const connected = "prj_01935b4e-7c2a-7d10-8f3e-00000000a0f2";
    const fixed = {
      "users.get": { ok: true, item: { ...user, user_id: USER_ID } },
      "ndf_homes.list": listOf([{ github_repo: "example-user/ndf-home", mark: "current", empty: false, private: true }]),
      "settings_backups.get": { ok: true, item: { ...backupDoc.normal[0]!.item, project_id: connected, backup: { state: "pending", written_at: null } } },
      "setting_plans.list": listOf([]),
      "themes.list": themesListDoc.normal[0],
      "secrets.list": listOf([]),
      "work_repositories.create": () => {
        world.replies["users.get"] = { ok: true, item: { ...user, user_id: USER_ID, work_project_id: connected } };
        return { ok: true, item: { project_id: connected, team_id: SOLO } };
      },
    };
    // 進みに合わせて変わる答え（getter）を、今の値で固定してから差し替える
    world.replies = { ...world.replies, ...fixed, "teams.list": listOf([{ team_id: SOLO, name: "ndf-home", my_role: "owner", solo: true }]) };
    await serveLocal(page, world);
    await signIn(page, "/");
    await expect(step(page)).toHaveAttribute("data-step-state", "open");
    await step(page).getByRole("link", { name: "別のサーバーで使っていた ndf-home を接続する" }).click();
    await page.locator('[data-part="ndf-home-plan"]').getByRole("button", { name: "接続する" }).click();
    const section = page.locator('[data-section="work-backup"]');
    await expect(section.locator("[data-difference]")).toHaveCount(4);
    await expect(section.getByRole("button", { name: "選んだ 4 件を取り込む" })).toBeEnabled();
    expect(world.calls.filter((c) => c.name.startsWith("setting_plans.") && c.name !== "setting_plans.list")).toEqual([]);
  });
});

test.describe("設定の「ndf-home」", () => {
  async function openWork(page: Page, replies: Record<string, unknown>): Promise<LocalWorld> {
    const world = newWorld({
      replies: {
        // ndf-home のリポジトリをまだ登録していない（work_project_id が無い）
        "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID } },
        "github_installations.list": listOf([]),
        ...replies,
      },
    });
    await serveLocal(page, world);
    await signIn(page, "/me?item=work");
    await expect(page.locator('[data-section="work-register"]')).toBeVisible();
    return world;
  }
  const plan = (page: Page) => page.locator('[data-part="ndf-home-plan"]');
  const soloTeam = { "teams.list": listOf([{ team_id: SOLO, name: "ndf-home", my_role: "owner", solo: true }]) };
  const homes = (rows: unknown[]) => ({ "ndf_homes.list": listOf(rows) });

  test("使い始めた後も作れ、名前を変えて GitHub のページを開ける", async ({ page }) => {
    const opened = await recordOpened(page);
    await openWork(page, { "teams.list": listOf([]), "teams.create": { ok: true, item: { team_id: SOLO } } });
    const create = page.locator('[data-part="ndf-home-create"]');
    await expect(create.getByLabel("リポジトリの名前")).toHaveValue("ndf-home");
    await expect(create).toContainText("名前は後から GitHub で変更しても、使い続けられます");
    await create.getByLabel("リポジトリの名前").fill("ideas");
    await create.getByRole("button", { name: "GitHub で作成" }).click();
    await expect.poll(opened).toEqual([created("ideas")]);
  });

  // GitHub に入っていない App は許可の後に戻り、もう入っている App は戻らない。どちらも同じ手順で終わる
  for (const installed of [false, true]) {
    test(`GitHub で作成した後、ndf-home の設定から離れずに登録まで終える（App が${installed ? "もう入っている" : "まだ入っていない"}）`, async ({ page }) => {
      const world = await openWork(page, { "teams.list": listOf([]), ...homes([]) });
      const user = usersGetDoc.normal[0]!.item;
      const project = "prj_01935b4e-7c2a-7d10-8f3e-00000000a0f2";
      world.replies["teams.create"] = () => {
        Object.assign(world.replies, soloTeam);
        return { ok: true, item: { team_id: SOLO } };
      };
      world.replies["work_repositories.create"] = () => {
        world.replies["users.get"] = { ok: true, item: { ...user, user_id: USER_ID, work_project_id: project } };
        return { ok: true, item: { project_id: project, team_id: SOLO } };
      };
      const github = await fakeGithub(page, world, { installed });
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
      if (installed) await allowing.close();
      else {
        // 戻り先に着いたウィンドウは、自分で閉じる
        await Promise.all([allowing.waitForEvent("close"), allowing.getByRole("link", { name: "Install" }).click()]);
      }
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
  }

  test("GitHub の許可に足さずに戻っても、同じ所からやり直せ、関係の無いリポジトリはオフで出る", async ({ page }) => {
    const world = await openWork(page, { ...soloTeam, ...homes([]) });
    const github = await fakeGithub(page, world, { installed: true });
    const register = page.locator('[data-section="work-register"]');
    await (await opens(page, () => register.getByRole("button", { name: "GitHub で作成" }).click())).close();
    const allow = register.getByRole("button", { name: "作成したリポジトリを使えるようにする" });
    const visit = async () => {
      const away = await opens(page, () => allow.click());
      await away.waitForURL(/github\.com\/apps\//);
      await away.close();
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    };
    await visit();
    await expect(register).toContainText("ndf-home は、まだ GitHub App で使えるようになっていません", { timeout: 15_000 });
    await expect(register.getByRole("checkbox", { name: RELATED.name })).not.toBeChecked();
    github.allow("ndf-home");
    await visit();
    await expect(register.getByRole("radio", { name: "example-user/ndf-home" })).toBeChecked({ timeout: 15_000 });
  });

  test("印のある ndf-home は、新しく作らずに「接続する」で登録する", async ({ page }) => {
    const opened = await recordOpened(page);
    const world = await openWork(page, {
      ...soloTeam,
      ...homes([{ github_repo: "example-user/ndf-home", mark: "current", empty: false, private: true }]),
      "work_repositories.create": { ok: true, item: { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a0f2", team_id: SOLO } },
    });
    await expect(plan(page)).toHaveAttribute("data-plan", "connect");
    await expect(plan(page)).toContainText("example-user/ndf-home に ndf-home の印があります");
    await expect(page.locator('[data-part="ndf-home-create"]')).toHaveCount(0);
    await plan(page).getByRole("button", { name: "接続する" }).click();
    await expect.poll(() => world.calls.filter((c) => c.name === "work_repositories.create").map((c) => c.item)).toEqual([expect.objectContaining({ team_id: SOLO, github_repo: "example-user/ndf-home" })]);
    expect(await opened()).toEqual([]);
  });

  test("印の無い同じ名前のリポジトリにはつながず、空いている名前 ndf-home-2 で作る", async ({ page }) => {
    const opened = await recordOpened(page);
    const world = await openWork(page, { ...soloTeam, ...homes([{ github_repo: "example-user/ndf-home", mark: "none", empty: false, private: true }]) });
    await expect(plan(page)).toHaveAttribute("data-plan", "create");
    await expect(plan(page)).toContainText("example-user/ndf-home はありますが、ndf-home の印（ndf-home.json）がありません");
    await expect(plan(page).getByLabel("リポジトリの名前")).toHaveValue("ndf-home-2");
    await expect(plan(page).getByRole("button", { name: "接続する" })).toHaveCount(0);
    await plan(page).getByRole("button", { name: "GitHub で作成" }).click();
    await expect.poll(opened).toEqual([created("ndf-home-2")]);
    expect(world.calls.some((c) => c.name === "work_repositories.create")).toBe(false);
  });

  test("印の無い空の ndf-home は、そのまま使ってよいかを聞いてから登録する", async ({ page }) => {
    const world = await openWork(page, {
      ...soloTeam,
      ...homes([{ github_repo: "example-user/ndf-home", mark: "none", empty: true, private: true }]),
      "work_repositories.create": { ok: true, item: { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a0f2", team_id: SOLO } },
    });
    await expect(plan(page)).toHaveAttribute("data-plan", "adopt");
    await expect(plan(page)).toContainText("example-user/ndf-home は空です");
    await plan(page).getByRole("button", { name: "このまま使う" }).click();
    await expect.poll(() => world.calls.filter((c) => c.name === "work_repositories.create").map((c) => c.item["github_repo"])).toEqual(["example-user/ndf-home"]);
  });
});

test.describe("登録した後の変更と解除", () => {
  const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
  const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
  const SESSION = "ses_01935b4e-7c2a-7d10-8f3e-00000000e421";
  const container = (state: string) => ({ ...containersDoc.normal[0]!.items[0]!, machine_id: MACHINE, session_id: SESSION, project_id: PROJECT, repository: "acme/notes", name: "採用の見直し", state });
  const user = (work_project_id?: string) => ({ ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, ...(work_project_id === undefined ? {} : { work_project_id }) } });
  const now = (page: Page) => page.locator('[data-section="work-now"]');
  const remove = (page: Page) => now(page).getByRole("button", { name: "登録を解除" });

  // サーバーの状態を持つ作り物。登録と解除で、users.get の指す先を変える
  async function openRegistered(page: Page, states: string[], replies: LocalWorld["replies"] = {}): Promise<LocalWorld> {
    const world = newWorld({
      replies: {
        "users.get": user(PROJECT),
        "teams.list": listOf([{ team_id: SOLO, name: "ndf-home", my_role: "owner", solo: true }]),
        "projects.list": listOf([{ project_id: PROJECT, team_id: SOLO, name: "notes", shared_document_repository: null }]),
        "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/old-name", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["."] }]),
        "secrets.list": listOf([]),
        "themes.list": themesListDoc.normal[0],
        "session_containers.list": listOf(states.map(container)),
        "github_installations.list": listOf([]),
        "ndf_homes.list": listOf([
          { github_repo: "acme/notes", mark: "current", empty: false, private: true },
        ]),
        ...replies,
      },
    });
    world.replies["session_containers.stop"] = () => {
      world.replies["session_containers.list"] = listOf([container("stopped")]);
      return { ok: true, item: { session_id: SESSION, state: "stopping" } };
    };
    world.replies["work_repositories.delete"] = () => {
      world.replies["users.get"] = user();
      return { ok: true, item: { project_id: PROJECT } };
    };
    world.replies["work_repositories.create"] = () => {
      world.replies["users.get"] = user(PROJECT);
      return { ok: true, item: { project_id: PROJECT, team_id: SOLO } };
    };
    await serveLocal(page, world);
    await signIn(page, "/me?item=work");
    await expect(now(page)).toBeVisible();
    return world;
  }
  // どの幅でも横にはみ出さない
  const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  const sent = (world: LocalWorld, name: string) => world.calls.filter((c) => c.name === name).map((c) => c.item);

  for (const next of ["acme/notes", "acme/plans"]) {
    test(`今の名前とリンクを出し、解除すると登録の前の表示に戻り、${next} を登録できる`, async ({ page }) => {
      const world = await openRegistered(page, []);
      await expect(now(page).getByRole("link", { name: "acme/notes" })).toHaveAttribute("href", "https://github.com/acme/notes");
      await noOverflow(page);
      world.replies["ndf_homes.list"] = listOf([{ github_repo: next, mark: "current", empty: false, private: true }]);
      await remove(page).click();
      await expect(page.locator('[data-section="work-register"]')).toBeVisible();
      await expect(page.locator('[data-part="work-removed"]')).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(sent(world, "work_repositories.delete")).toEqual([{ project_id: PROJECT, repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021" }]);
      await page.getByRole("button", { name: "接続する" }).click();
      await expect(now(page)).toBeVisible();
      expect(sent(world, "work_repositories.create")).toEqual([expect.objectContaining({ github_repo: next })]);
    });
  }

  test("動いているセッションがあれば断って止める入口を出し、止めた後は、再開できなくなることを確かめてから解除する", async ({ page }) => {
    const world = await openRegistered(page, ["running"]);
    await expect(remove(page)).toBeEnabled();
    await remove(page).click();
    const blocking = now(page).locator('[data-part="active-sessions"]');
    await expect(blocking).toContainText("採用の見直し");
    await noOverflow(page);
    expect(sent(world, "work_repositories.delete")).toEqual([]);
    await blocking.getByRole("button", { name: "停止" }).click();
    await expect(blocking).toHaveCount(0);

    await remove(page).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator('[data-part="lost-sessions"]')).toContainText("採用の見直し");
    await dialog.getByRole("button", { name: "登録を解除" }).click();
    await expect(page.locator('[data-section="work-register"]')).toBeVisible();
  });

  test.describe("設定の控え（#2121）", () => {
    const COMMIT = "0123456789abcdef0123456789abcdef01234567";
    const backup = (state: string) => ({ ok: true, item: { ...backupDoc.normal[0]!.item, project_id: PROJECT, commit: COMMIT, backup: { state, written_at: "2026-01-02T03:04:00.000Z" } } });
    const section = (page: Page) => page.locator('[data-section="work-backup"]');

    test("ほかで変わった控えを知らせ、確かめてから上書きすると、まだ書いていない状態に変わる", async ({ page }) => {
      const world = await openRegistered(page, [], { "settings_backups.get": backup("stopped"), "setting_plans.list": listOf([]) });
      world.replies["settings_backups.overwrite"] = () => {
        world.replies["settings_backups.get"] = backup("pending");
        return { ok: true, item: { project_id: PROJECT } };
      };
      await expect(section(page)).toContainText("ほかで変わった控えがあります");
      await expect(section(page).locator("time")).toHaveAttribute("datetime", "2026-01-02T03:04:00.000Z");
      // 選ぶまでは、差分を出さず、どちらの操作も呼ばない
      await expect(section(page).getByRole("button", { name: "取り込む", exact: true })).toBeVisible();
      await expect(section(page).locator("[data-difference]")).toHaveCount(0);
      expect(world.calls.filter((c) => ["settings_backups.complete_import", "settings_backups.overwrite", "setting_plans.import"].includes(c.name))).toEqual([]);
      await noOverflow(page);
      const overwrite = section(page).getByRole("button", { name: "こちらで上書きする" });
      const dialog = page.getByRole("dialog");
      // やめれば、何も送らない
      await overwrite.click();
      await expect(dialog).toContainText("ほかで書いた控えにだけある設定は消えます");
      await dialog.getByRole("button", { name: "キャンセル" }).click();
      await expect(dialog).toHaveCount(0);
      expect(sent(world, "settings_backups.overwrite")).toEqual([]);

      await overwrite.click();
      await dialog.getByRole("button", { name: "こちらで上書きする" }).click();
      await expect(section(page).locator('[data-backup-state="pending"]')).toBeVisible();
      await expect(overwrite).toHaveCount(0);
      expect(sent(world, "settings_backups.overwrite")).toEqual([expect.objectContaining({ project_id: PROJECT, commit: COMMIT })]);
    });

    // 取り込みの案を作ると一覧に出て、確定すると変更の状態が変わる作り物
    const importReplies = (world: LocalWorld) => {
      const plan = plansDoc.edge.flatMap(({ items }): { plan_id: string; changes: object[] }[] => items).find((row) => !("session_id" in row))!;
      const done = new Set<unknown>();
      world.replies["setting_plans.import"] = () => {
        world.replies["setting_plans.list"] = () => listOf([{ ...plan, changes: plan.changes.map((change, index) => ({ ...change, state: done.has(index) ? "applied" : "open" })) }]);
        return { ok: true, item: { plan_id: plan.plan_id, refused: [], secrets: [] } };
      };
      world.replies["setting_plans.apply"] = (item: Record<string, unknown>) => {
        done.add(item["index"]);
        return { ok: true, item: { plan_id: plan.plan_id, index: item["index"] } };
      };
    };

    test("止まった控えを取り込むと、選んだ項目を案にして確定し、取り込みを終える（#2192）", async ({ page }) => {
      const world = await openRegistered(page, [], { "settings_backups.get": backup("stopped"), "setting_plans.list": listOf([]), "notification_targets.list": listOf([]) });
      importReplies(world);
      world.replies["settings_backups.complete_import"] = () => {
        world.replies["settings_backups.get"] = { ok: true, item: { ...backup("pending").item, differences: [], secrets: [] } };
        return { ok: true, item: { project_id: PROJECT } };
      };
      await section(page).getByRole("button", { name: "取り込む", exact: true }).click();
      await expect(section(page).locator("[data-difference]")).toHaveCount(4);
      // シークレットは名前だけ
      await expect(section(page).locator('[data-part="import-secrets"] li')).toHaveText(["NPM_TOKEN"]);
      await noOverflow(page);
      await section(page).locator('[data-difference="teams/0"]').getByRole("checkbox").uncheck();
      await section(page).getByRole("button", { name: "選んだ 3 件を取り込む" }).click();

      const plan = section(page).locator('[data-part="import-plan"]');
      await plan.getByLabel("プロジェクト「acme-web」のチーム").selectOption(SOLO);
      await noOverflow(page);
      await plan.getByRole("button", { name: "確定する（2 件）" }).click();
      await expect(section(page).locator('[data-part="finish-note"]')).toContainText("取り込みを終えました");
      await expect(section(page).locator('[data-backup-state="pending"]')).toBeVisible();
      expect(sent(world, "setting_plans.import").map((item) => [item["commit"], item["items"]])).toEqual([[COMMIT, [{ file: "ndf_user", index: 0 }, { file: "account", index: 0 }, { file: "projects", index: 0 }]]]);
      expect(sent(world, "setting_plans.apply").map((item) => item["index"])).toEqual([0, 1]);
      expect(sent(world, "setting_plans.apply")[1]!["change"]).toMatchObject({ kind: "project_create", team_id: SOLO });
      expect(sent(world, "settings_backups.complete_import")).toEqual([{ project_id: PROJECT, commit: COMMIT }]);
      expect(sent(world, "settings_backups.overwrite")).toEqual([]);
    });
  });

  // 変更の後は、指す先が別のプロジェクトになる。テーマの一覧もセッションの始まりも、送られたプロジェクトで答える
  test("別のリポジトリに変更すると、テーマの一覧と次のミッションのセッションが新しいリポジトリを使う", async ({ page }) => {
    const NEXT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a0f3";
    const world = await openRegistered(page, []);
    const set = themesListDoc.normal[0]!.items[0]!;
    const homes = [
      { github_repo: "acme/notes", mark: "current", empty: false, private: true },
      { github_repo: "acme/ndf-home-2", mark: "current", empty: false, private: true },
    ];
    world.replies["ndf_homes.list"] = listOf(homes);
    world.replies["work_repositories.update"] = () => {
      world.replies["users.get"] = user(NEXT);
      world.replies["projects.list"] = listOf([{ project_id: NEXT, team_id: SOLO, name: "ndf-home-2", shared_document_repository: null }]);
      world.replies["repositories.list"] = listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a022", project_id: NEXT, github_repo: "acme/ndf-home-2", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["."] }]);
      world.replies["themes.list"] = listOf([{ ...set, project_id: NEXT, repository: "acme/ndf-home-2", themes: [{ ...set.themes[0]!, name: "新しい側のテーマ" }] }]);
      return { ok: true, item: { project_id: NEXT, new_repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a022" } };
    };
    world.replies["consultations.create"] = { ok: true, item: { session_id: SESSION, state: "preparing" } };
    // 今のリポジトリの名前と、変更と解除の入口が並ぶ
    await expect(now(page).getByRole("link", { name: "acme/notes" })).toBeVisible();
    await expect(remove(page)).toBeVisible();
    await now(page).getByRole("button", { name: "別のリポジトリに変更" }).click();
    await expect(now(page).locator('[data-part="ndf-home-plan"]')).toContainText("acme/ndf-home-2");
    await noOverflow(page);
    await now(page).getByRole("button", { name: "接続する" }).click();

    await expect(page.locator('[data-part="work-changed"]')).toContainText("acme/ndf-home-2");
    await expect(now(page).getByRole("link", { name: "acme/ndf-home-2" })).toBeVisible();
    await expect(page.getByRole("link", { name: "新しい側のテーマ" })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(sent(world, "work_repositories.update")).toEqual([{ project_id: PROJECT, repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", github_repo: "acme/ndf-home-2" }]);

    await page.getByLabel("短い名前").fill("来期の方針");
    await page.getByRole("button", { name: "考えはじめる", exact: true }).click();
    await expect.poll(() => sent(world, "consultations.create").map((item) => item["project_id"])).toEqual([NEXT]);
  });

  test("別のリポジトリへの変更でも、作成から決定まで設定から離れずに終える", async ({ page }) => {
    const world = await openRegistered(page, []);
    world.replies["work_repositories.update"] = { ok: true, item: { project_id: PROJECT, new_repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a022" } };
    const github = await fakeGithub(page, world, { installed: true, linked: [RELATED.repository_id] });
    await now(page).getByRole("button", { name: "別のリポジトリに変更" }).click();
    const change = page.locator('[data-part="home-change"]');
    await expect(change.locator('a[href*="github.com/new"], a[href^="/t/"]')).toHaveCount(0);
    await (await opens(page, () => change.getByRole("button", { name: "GitHub で作成" }).click())).close();
    const away = await opens(page, () => change.getByRole("button", { name: "作成したリポジトリを使えるようにする" }).click());
    await away.waitForURL(/github\.com\/apps\//);
    github.allow("ndf-home");
    await away.close();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    // 読み直した後も、変更の欄が開いたまま続く
    await expect(change.getByRole("radio", { name: "example-user/ndf-home" })).toBeChecked({ timeout: 15_000 });
    await noOverflow(page);
    // もう結んでいるものは、外さない
    expect(sent(world, "github_installations.link").map((item) => item["repository_ids"])).toEqual([[RELATED.repository_id, 2002]]);
    await change.getByRole("button", { name: "このリポジトリに変更" }).click();
    await expect.poll(() => sent(world, "work_repositories.update").map((item) => item["github_repo"])).toEqual(["example-user/ndf-home"]);
  });
});
