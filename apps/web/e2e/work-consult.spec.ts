import diffsDoc from "@nd-factory/contracts/generated/dummy/consultation_diffs.list.json" with { type: "json" };
import projectsListDoc from "@nd-factory/contracts/generated/dummy/projects.list.json" with { type: "json" };
import teamsListDoc from "@nd-factory/contracts/generated/dummy/teams.list.json" with { type: "json" };
import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json" with { type: "json" };
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json" with { type: "json" };
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { type LocalWorld, humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signInSaved, stubNetwork, USER_ID } from "./support/network.ts";

// テーマの画面の AI との相談と、書く前の差分（docs/nd-factory/detail/work-repository.md の「テーマの画面での相談」）。値は生成した見本と作り物。
// 3 つの幅の枠（360px・768px・1280px）で打つ

test.use({ serviceWorkers: "allow" });

const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const DETAIL = themesGetDoc.normal[0]!.item;
const DIFF = diffsDoc.normal[0]!.items[0]!;
const SESSION = DIFF.session_id;

type Row = Record<string, unknown>;

function consultingContainer(): Row {
  return {
    machine_id: DIFF.machine_id,
    session_id: SESSION,
    project_id: PROJECT,
    repository: DETAIL.repository,
    branch: null,
    name: null,
    short_id: 21,
    repository_facts: null,
    consultation: { theme_id: DETAIL.theme_id, web: false, push: null },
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
}

async function openTheme(page: Page): Promise<{ world: LocalWorld; container: Row }> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const container = consultingContainer();
  const world = newWorld({
    session: sessionRow({ machine_id: DIFF.machine_id, container_id: SESSION, place: { name: null } }),
    replies: {
      "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, work_project_id: PROJECT } },
      "themes.list": themesListDoc.normal[0],
      "themes.get": themesGetDoc.normal[0],
      "consultation_diffs.list": listOf([DIFF]),
      "local_inputs.create": { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } },
    },
  });
  pushLines(world, [humanLine(1)]);
  Object.defineProperty(world.replies, "session_containers.list", { enumerable: true, get: () => listOf([container]) });
  // 押されたら、マシンが push を終えたことにする
  Object.defineProperty(world.replies, "consultations.push", {
    enumerable: true,
    get: () => {
      const sent = world.calls.findLast((c) => c.name === "consultations.push")!.item;
      container["consultation"] = { theme_id: DETAIL.theme_id, web: false, push: { commit: sent["commit"], base: DIFF.base, state: "pushed", problem: null } };
      world.replies["consultation_diffs.list"] = listOf([]);
      return { ok: true, item: container };
    },
  });
  await serveLocal(page, world);
  await signInSaved(page, "/me?item=work");
  await page.getByRole("link", { name: DETAIL.name }).click();
  await expect(page.locator('[data-section="aim"]')).toContainText("製品を良くする提案");
  return { world, container };
}

const talk = (page: Page) => page.locator(".nd-theme-talk");
const narrow = (page: Page) => page.viewportSize()!.width < 1024;
// 狭い画面では、文書と相談を切り替えて相談を出す
async function showTalk(page: Page): Promise<void> {
  if (narrow(page)) await page.getByRole("button", { name: "相談", exact: true }).click();
}
const pushes = (world: LocalWorld) => world.calls.filter((c) => c.name === "consultations.push");

test("テーマを開いて相談し、書く前の差分を読んでから「文書に書く」を押したときだけ、読んだコミットを書く", async ({ page }) => {
  const { world } = await openTheme(page);
  await showTalk(page);
  await expect(talk(page).locator("[data-file]").first()).toContainText(DIFF.files[0]!.path);
  await expect(talk(page)).toContainText("まず請求の問い合わせから始める");

  await talk(page).locator(".nd-composer textarea").fill("決めたことを書いて");
  await talk(page).locator(".nd-composer textarea").press("Enter");
  await expect.poll(() => world.calls.some((c) => c.name === "local_inputs.create")).toBe(true);
  // 押すまでは書かない
  await page.waitForTimeout(500);
  expect(pushes(world)).toEqual([]);

  // 「まだ決めない」は畳むだけで、書かない
  await talk(page).getByRole("button", { name: "まだ決めない" }).click();
  await expect(talk(page).locator('[data-diff="held"]')).toBeVisible();
  expect(pushes(world)).toEqual([]);
  await talk(page).getByRole("button", { name: "差分を読み直す" }).click();

  await talk(page).getByRole("button", { name: "文書に書く" }).click();
  await expect(talk(page).locator('[data-part="consult-pushed"]')).toBeVisible();
  expect(pushes(world).map((c) => c.item["commit"])).toEqual([DIFF.commit]);
});

test("GitHub の文書が先へ進んだ差分は書けず、取り込んで作り直すよう知らせる", async ({ page }) => {
  const { world } = await openThemeWith(page, { ...DIFF, behind: true });
  await expect(talk(page).locator('[data-part="consult-behind"]')).toBeVisible();
  await expect(talk(page).getByRole("button", { name: "文書に書く" })).toBeDisabled();
  expect(pushes(world)).toEqual([]);
});

async function openThemeWith(page: Page, diff: typeof DIFF): Promise<{ world: LocalWorld }> {
  const opened = await openTheme(page);
  opened.world.replies["consultation_diffs.list"] = listOf([diff]);
  await page.reload();
  await expect(page.locator('[data-section="aim"]')).toBeVisible();
  await showTalk(page);
  return opened;
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`テーマの画面の文書と相談は、横にはみ出さない（${colorScheme}）`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await openTheme(page);
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    expect(await fits()).toBe(true);
    if (narrow(page)) {
      await expect(talk(page)).toBeHidden();
      await showTalk(page);
      await expect(page.locator(".nd-theme-doc")).toBeHidden();
    } else {
      await expect(page.getByRole("button", { name: "相談", exact: true })).toBeHidden();
    }
    await expect(talk(page).locator("[data-file]").first()).toBeVisible();
    await expect(talk(page).locator(".nd-composer textarea")).toBeVisible();
    expect(await fits()).toBe(true);
  });
}

test("「新しく考えはじめる」は、日付と短い名前のフォルダと新しいテーマの ID で相談を始め、そのテーマの画面へ移る", async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld({
    replies: {
      "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, work_project_id: PROJECT } },
      "themes.list": themesListDoc.normal[0],
      "themes.get": { ok: false, status: 404, reason: "not_found" },
      "session_containers.list": listOf([]),
    },
  });
  Object.defineProperty(world.replies, "consultations.create", {
    enumerable: true,
    get: () => ({ ok: true, item: { ...consultingContainer(), state: "preparing", consultation: { theme_id: world.calls.findLast((c) => c.name === "consultations.create")!.item["theme_id"], web: false, push: null } } }),
  });
  await serveLocal(page, world);
  await signInSaved(page, "/me?item=work");
  const begin = page.locator('[data-section="work-begin"]');
  await begin.getByLabel("短い名前").fill("請求 の分け方");
  await expect(begin).toContainText(/themes\/\d{4}-\d{2}-\d{2}-請求-の分け方/);
  await begin.getByRole("button", { name: "相談を始める" }).click();
  await expect.poll(() => world.calls.find((c) => c.name === "consultations.create")?.item).toMatchObject({ folder: expect.stringMatching(/^themes\/\d{4}-\d{2}-\d{2}-請求-の分け方$/), web: false });
  const themeId = String(world.calls.find((c) => c.name === "consultations.create")!.item["theme_id"]);
  expect(themeId).toMatch(/^thm_/);
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(themeId)));
});

// 新しいテーマは、「文書に書く」まで GitHub に theme.md が無い（#1416）
async function openNewTheme(page: Page, consulting: boolean): Promise<{ world: LocalWorld }> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const container = consultingContainer();
  const world = newWorld({
    session: sessionRow({ machine_id: DIFF.machine_id, container_id: SESSION, place: { name: null } }),
    replies: {
      "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, work_project_id: PROJECT } },
      "themes.list": themesListDoc.normal[0],
      "themes.get": { ok: false, status: 404, reason: "not_found" },
      "session_containers.list": listOf(consulting ? [container] : []),
      "consultation_diffs.list": listOf([DIFF]),
      // テーマの 404 は、ndf-home のリポジトリのプロジェクトがまだ見えるかを一覧で確かめさせる
      "projects.list": projectsListDoc.normal[0],
      "teams.list": teamsListDoc.normal[0],
    },
  });
  pushLines(world, [humanLine(1)]);
  Object.defineProperty(world.replies, "consultations.push", {
    enumerable: true,
    get: () => {
      const sent = world.calls.findLast((c) => c.name === "consultations.push")!.item;
      container["consultation"] = { theme_id: DETAIL.theme_id, web: false, push: { commit: sent["commit"], base: DIFF.base, state: "pushed", problem: null } };
      world.replies["session_containers.list"] = listOf([container]);
      world.replies["consultation_diffs.list"] = listOf([]);
      world.replies["themes.get"] = themesGetDoc.normal[0];
      return { ok: true, item: container };
    },
  });
  await serveLocal(page, world);
  await signInSaved(page, "/me?item=work");
  await expect(page.getByRole("link", { name: DETAIL.name })).toBeVisible();
  await page.goto(`/p/${PROJECT}/themes/${encodeURIComponent(DETAIL.theme_id)}`);
  return { world };
}

test("新しいテーマの相談の間は、見つからないと出さず、まだ theme.md が無いことと「文書に書く」で出ることを示す。書いた後は読み直さずに中身が出る", async ({ page }) => {
  // テーマの 404 は、プロジェクトがまだ見えるかを一覧で確かめ直させる。確かめ直しが別の書き込みと重なると、次のそろえ方の回（30 秒ごと）まで待つ
  test.setTimeout(90_000);
  await openNewTheme(page, true);
  const unwritten = page.locator('[data-part="theme-unwritten"]');
  await expect(unwritten).toBeVisible({ timeout: 45_000 });
  await expect(unwritten).toContainText("theme.md はまだありません");
  await expect(unwritten).toContainText("「文書に書く」");
  await expect(page.getByText("見つからないか、見る権限がありません")).toHaveCount(0);

  await showTalk(page);
  await talk(page).getByRole("button", { name: "文書に書く" }).click();
  await expect(talk(page).locator('[data-part="consult-pushed"]')).toBeVisible();
  if (narrow(page)) await page.getByRole("button", { name: "文書", exact: true }).click();
  await expect(page.locator('[data-section="aim"]')).toContainText("製品を良くする提案");
  await expect(unwritten).toHaveCount(0);
});

test("相談が無く theme.md も無いテーマは、今までどおり見つからないと出す", async ({ page }) => {
  await openNewTheme(page, false);
  await expect(page.getByText("見つからないか、見る権限がありません")).toBeVisible();
  await expect(page.locator('[data-part="theme-unwritten"]')).toHaveCount(0);
});
