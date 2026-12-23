import containersDoc from "@nd-factory/contracts/generated/dummy/session_containers.list.json" with { type: "json" };
import backupDoc from "@nd-factory/contracts/generated/dummy/settings_backups.get.json" with { type: "json" };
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
    await openWork(page, { "teams.list": listOf([]) });
    const create = page.locator('[data-part="ndf-home-create"]');
    await expect(create.getByLabel("リポジトリの名前")).toHaveValue("ndf-home");
    await expect(create).toContainText("名前は後から GitHub で変更しても、使い続けられます");
    await create.getByLabel("リポジトリの名前").fill("ideas");
    await create.getByRole("button", { name: "GitHub で作成" }).click();
    await expect.poll(opened).toEqual([created("ideas")]);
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
    const flag = (on: boolean) => ({ ok: true, item: { flags: [{ name: "settings_backup", on }] } });
    const section = (page: Page) => page.locator('[data-section="work-backup"]');

    test("ほかで変わった控えを知らせ、確かめてから上書きすると、まだ書いていない状態に変わる", async ({ page }) => {
      const world = await openRegistered(page, [], { "feature_flags.get": flag(true), "settings_backups.get": backup("stopped") });
      world.replies["settings_backups.overwrite"] = () => {
        world.replies["settings_backups.get"] = backup("pending");
        return { ok: true, item: { project_id: PROJECT } };
      };
      await expect(section(page)).toContainText("ほかで変わった控えがあります");
      await expect(section(page).locator("time")).toHaveAttribute("datetime", "2026-01-02T03:04:00.000Z");
      await expect(section(page).getByRole("button", { name: "取り込む" })).toHaveCount(0);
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

    test("トグルが Off の間は、控えの欄を出さず、控えの操作を呼ばない", async ({ page }) => {
      const world = await openRegistered(page, [], { "feature_flags.get": flag(false), "settings_backups.get": backup("stopped") });
      await expect(page.locator('[data-section="work-now"]').getByRole("link", { name: "acme/notes" })).toBeVisible();
      await expect.poll(() => sent(world, "feature_flags.get").length).toBeGreaterThan(0);
      await expect(section(page)).toHaveCount(0);
      expect(world.calls.filter((c) => c.name.startsWith("settings_backups."))).toEqual([]);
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
});
