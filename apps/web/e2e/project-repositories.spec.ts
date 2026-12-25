import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { listOf } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, USER_ID } from "./support/network.ts";
import { PROJECT, type Row, serveNdfSettings } from "./support/ndf-settings-world.ts";
import { projectsPane } from "./support/projects-page.ts";

// プロジェクトの設定（R28）のリポジトリの行と、追加する候補の一覧（docs/nd-factory/project-settings.md の「リポジトリの行」「保存と元に戻す」。#2318）。
// 値は作り物だけを使い、送った変更が効くサーバーで動かす

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const URL = `/p/${PROJECT}/settings`;
const LONG = `acme/${"very-long-repository-name-".repeat(3)}x`;
const repoId = (n: number) => `repo_01935b4e-7c2a-7d10-8f3e-00000000b2${String(n).padStart(2, "0")}`;
const repository = (n: number, github_repo: string, over: Row = {}): Row => ({ repo_id: repoId(n), project_id: PROJECT, github_repo, primary: false, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"], ...over });

// acme/legacy は、ほかのオーナーが追加したもの。本人の導入に無い
const ROWS = [repository(2, "acme/api", { doc_branch: "main", doc_paths: ["design", "docs/guide"] }), repository(1, "acme/web", { primary: true }), repository(3, "acme/legacy"), repository(4, LONG)];
const LINKED = { installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories: ["acme/web", "acme/api", LONG, "acme/docs", "acme/batch", "acme/reports"], private_repositories: [], readers: null };

async function open(page: Page, { role = "owner", locale = "ja", installations = () => listOf([LINKED]) as unknown }: { role?: "owner" | "member"; locale?: "ja" | "en"; installations?: () => unknown } = {}, path = `${URL}?item=repositories`) {
  const world = await serveNdfSettings(page);
  let rows = ROWS;
  Object.assign(world.replies, {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: role }]),
    "users.get": { ok: true, item: { user_id: USER_ID, display_name: "acme", locale, conversation_language: "ja", color_theme: "standard", time_zone: "Asia/Tokyo", created_at: "2026-01-01T00:00:00.000Z", logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: "2026-01-01T00:00:00.000Z", delete_pending: false }], version: 1 } },
    "projects.get": { ok: true, item: { project_id: PROJECT, team_id: TEAM, name: "acme-web", version: 1, transfer: null, running_sessions: 0, shared_document_repository: null, cloud_federation: null } },
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: "acme/reports" }]),
    "secrets.list": listOf([]),
    "github_installations.list": installations,
    "repositories.list": () => listOf(rows),
    "repositories.remove": (item: Row) => {
      rows = rows.filter((row) => row["repo_id"] !== item["repo_id"]);
      return { ok: true, item: { repo_id: item["repo_id"] } };
    },
    "repositories.add": (item: Row) => {
      const added = repository(90 + rows.length, item["github_repo"] as string, { doc_branch: item["doc_branch"] ?? null, doc_paths: item["doc_paths"] ?? ["docs"] });
      rows = [...rows, added];
      return { ok: true, item: { repo_id: added["repo_id"], project_id: PROJECT } };
    },
  });
  await signIn(page, path);
  await expect(item(page)).toBeVisible();
  const sent = (name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);
  return { world, sent };
}

const item = (page: Page) => projectsPane(page).locator('[data-item="repositories"]');
const row = (page: Page, name: string) => item(page).locator(`[data-repository="${name}"]`);
const add = (page: Page) => item(page).locator('[data-part="quick"] button');
const field = (page: Page) => item(page).getByRole("combobox");
const option = (page: Page, name: string) => item(page).locator(`[data-candidate="${name}"]`);
const result = (page: Page) => item(page).locator("[data-save-result]");
const location = (page: Page, name: string) => row(page, name).locator('[data-part="document-location"]');
const buttonIn = (at: Locator, name: string) => at.getByRole("button", { name, exact: true });

async function choose(page: Page, name: string, action: string) {
  await row(page, name).locator(".nd-menu-button").click();
  await buttonIn(row(page, name), action).click();
}

for (const locale of ["ja", "en"] as const) {
  for (const role of ["owner", "member"] as const) {
    test(`どの幅でも、行の列の左端がそろい、はみ出さない（${locale}・${role}）`, async ({ page }, info) => {
      test.skip(info.project.name !== "desktop", "幅を自分で変える");
      await open(page, { role, locale });
      await expect(item(page).locator("[data-repository]")).toHaveCount(4);
      // メインを先頭に置く
      await expect(item(page).locator("[data-repository]").first()).toHaveAttribute("data-repository", "acme/web");
      await expect(location(page, "acme/api")).toHaveText(locale === "ja" ? "文書の場所: main: design, docs/guide" : "Documents: main: design, docs/guide");
      for (const width of [1280, 800, 390, 360]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(async () => {
          for (const column of [".nd-repository-kind", ".nd-repository-name", ".nd-repository-read", ...(role === "owner" ? [".nd-menu-button"] : [])]) {
            const lefts = await item(page).locator(`[data-repository] ${column}`).evaluateAll((all) => all.map((el) => Math.round(el.getBoundingClientRect().left)));
            expect(lefts, `${column} ${width}`).toHaveLength(4);
            expect(new Set(lefts).size, `${column} ${width}: ${lefts.join()}`).toBe(1);
          }
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
          expect(await overflowingLabels(page)).toEqual([]);
          expect(await smallTargets(page)).toEqual([]);
        }).toPass({ timeout: 5_000 });
        if (width === 390) {
          const [name, read] = await Promise.all([".nd-repository-name", ".nd-repository-read"].map((at) => row(page, "acme/web").locator(at).boundingBox()));
          expect(read!.y).toBeGreaterThanOrEqual(name!.y + name!.height - 1);
          expect(read!.x).toBeCloseTo(name!.x, 0);
        }
        await page.screenshot({ path: info.outputPath(`rows-${width}.png`) });
      }
      if (role === "member") await expect(item(page).locator(".nd-menu-button")).toHaveCount(0);
    });
  }
}

test("候補は矢印キーで動かしても追加せず、Enter で追加する。置き場の候補は Enter でも追加しない", async ({ page }) => {
  const { sent } = await open(page, {}, URL);
  await add(page).click();
  await field(page).focus();
  // 移る前の Enter では追加しない
  await page.keyboard.press("Enter");
  await expect(field(page)).not.toHaveAttribute("aria-activedescendant");
  for (const name of ["acme/docs", "acme/batch", "acme/reports", "acme/docs"]) {
    await page.keyboard.press("ArrowDown");
    await expect(item(page).locator('[role="option"][aria-selected="true"]')).toHaveAttribute("data-candidate", name);
  }
  await page.keyboard.press("ArrowUp");
  await expect(option(page, "acme/reports")).toHaveAttribute("aria-selected", "true");
  await expect(option(page, "acme/reports")).toContainText("共有文書の置き場");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowUp");
  await expect(option(page, "acme/batch")).toHaveAttribute("aria-selected", "true");
  await expect(result(page)).toHaveCount(0);
  expect(sent("repositories.add")).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(result(page).getByRole("status")).toHaveText("acme/batch: リポジトリを追加しました");
  await expect(add(page)).toBeFocused();
  expect(sent("repositories.add")).toEqual([expect.objectContaining({ project_id: PROJECT, github_repo: "acme/batch" })]);
});

test("候補は名前で絞れる。読み終わるまでは読み込み中を出す", async ({ page }) => {
  let answer: (value: unknown) => void = () => {};
  const waiting = new Promise((resolve) => (answer = resolve));
  await open(page, { installations: () => waiting }, URL);
  await add(page).click();
  await expect(item(page).locator('[data-part="below"]')).toContainText("読み込んでいます");
  await expect(field(page)).toHaveCount(0);
  answer(listOf([LINKED]));
  await field(page).fill("DOC");
  await expect(item(page).getByRole("option")).toHaveCount(1);
  await field(page).fill("none");
  await expect(item(page).locator('[data-part="add"]')).toContainText("当てはまるリポジトリがありません");
});

test("自分で戻せるリポジトリの削除は確認を出さず、「元に戻す」で文書の場所も戻る", async ({ page }) => {
  const { sent } = await open(page);
  await choose(page, "acme/api", "プロジェクトから削除");
  await expect(result(page).getByRole("status")).toContainText("acme/api: リポジトリをプロジェクトから削除しました");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(row(page, "acme/api")).toHaveCount(0);
  await expect(add(page)).toBeFocused();
  await buttonIn(result(page), "元に戻す").click();
  await expect(result(page).getByRole("status")).toHaveText("acme/api: リポジトリの削除を元に戻しました");
  await expect(location(page, "acme/api")).toHaveText("文書の場所: main: design, docs/guide");
  expect(sent("repositories.add")).toEqual([expect.objectContaining({ github_repo: "acme/api", doc_branch: "main", doc_paths: ["design", "docs/guide"] })]);
});

test("1 人で戻せないリポジトリの削除だけ、確認を出す", async ({ page }) => {
  const { sent } = await open(page);
  await choose(page, "acme/legacy", "プロジェクトから削除");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("あなたの GitHub との接続に無いリポジトリです");
  await buttonIn(dialog, "キャンセル").click();
  await expect(dialog).toHaveCount(0);
  expect(sent("repositories.remove")).toEqual([]);
  await choose(page, "acme/legacy", "プロジェクトから削除");
  await buttonIn(dialog, "プロジェクトから削除").click();
  await expect(result(page).getByRole("status")).toContainText("acme/legacy: リポジトリをプロジェクトから削除しました");
  await expect(buttonIn(result(page), "元に戻す")).toHaveCount(0);
  expect(sent("repositories.remove")).toEqual([{ project_id: PROJECT, repo_id: repoId(3) }]);
});

test("本人の導入を読めないときは、自分で追加したリポジトリの削除でも確認を出す", async ({ page }) => {
  const { sent } = await open(page, { installations: () => ({ ok: false, status: 503, reason: "unavailable" }) });
  await choose(page, "acme/api", "プロジェクトから削除");
  await expect(page.getByRole("dialog")).toContainText("GitHub との接続を読めないため");
  expect(sent("repositories.remove")).toEqual([]);
});

test("「⋯」・文書の場所の欄・候補の一覧が、どの幅でもはみ出さず、読み上げの検査に通る", async ({ page }, info) => {
  await open(page);
  const sound = async (scene: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), scene).toBe(true);
    expect(await overflowingLabels(page), scene).toEqual([]);
    expect(await smallTargets(page), scene).toEqual([]);
    expect((await new AxeBuilder({ page }).include('[data-settings="projects"]').analyze()).violations, scene).toEqual([]);
    await page.screenshot({ path: info.outputPath(`${scene}.png`) });
  };
  await row(page, "acme/api").locator(".nd-menu-button").click();
  await expect(buttonIn(row(page, "acme/api"), "文書の場所を変更")).toBeInViewport();
  await sound("menu");
  await buttonIn(row(page, "acme/api"), "文書の場所を変更").click();
  await expect(row(page, "acme/api").getByRole("textbox").first()).toBeFocused();
  await sound("places");
  await buttonIn(row(page, "acme/api"), "キャンセル").click();
  await expect(row(page, "acme/api").locator(".nd-menu-button")).toBeFocused();
  await add(page).click();
  await field(page).press("ArrowDown");
  await sound("candidates");
});
