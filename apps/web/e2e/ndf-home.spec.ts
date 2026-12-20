import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { firstSetupWorld } from "./support/first-setup.ts";
import { type LocalWorld, listOf, newWorld, serveLocal } from "./support/local-server.ts";
import { signIn, stubNetwork, USER_ID } from "./support/network.ts";

// ndf-home を作る・つなぐ（#1595。docs/nd-factory/mission-work.md の「専用のリポジトリ」）。セットアップ（R18）と設定の「ndf-home」（R14）の両方から、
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
