import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { listOf } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, USER_ID } from "./support/network.ts";
import { PROJECT, type Row, serveNdfSettings } from "./support/ndf-settings-world.ts";
import { projectsPane } from "./support/projects-page.ts";

// プロジェクトの設定（R28）のリポジトリの行・追加する候補・サブの巡回の配置（docs/nd-factory/project-settings.md の「リポジトリの行」「サブの巡回」。#2318・#2684）。
// 追加・削除・絞り込み・巡回の変更は、apps/web/test の project-settings・project-sub-patrols の単体テストが見る。値は作り物だけを使う

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const LONG = `acme/${"very-long-repository-name-".repeat(3)}x`;
const repoId = (n: number) => `repo_01935b4e-7c2a-7d10-8f3e-00000000b2${String(n).padStart(2, "0")}`;
const repository = (n: number, github_repo: string, over: Row = {}): Row => ({ repo_id: repoId(n), project_id: PROJECT, github_repo, primary: false, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"], ...over });

// acme/legacy は、ほかのオーナーが追加したもの。本人の導入に無い
const ROWS = [repository(2, "acme/api", { doc_branch: "main", doc_paths: ["design", "docs/guide"] }), repository(1, "acme/web", { primary: true }), repository(3, "acme/legacy"), repository(4, LONG)];
const LINKED = { installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories: ["acme/web", "acme/api", LONG, "acme/docs", "acme/batch", "acme/reports"], private_repositories: [], readers: null };

async function open(page: Page) {
  const world = await serveNdfSettings(page);
  Object.assign(world.replies, {
    "users.get": { ok: true, item: { user_id: USER_ID, display_name: "acme", locale: "en", conversation_language: "ja", color_theme: "standard", time_zone: "Asia/Tokyo", created_at: "2026-01-01T00:00:00.000Z", logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: "2026-01-01T00:00:00.000Z", delete_pending: false }], version: 1 } },
    "projects.get": { ok: true, item: { project_id: PROJECT, team_id: TEAM, name: "acme-web", version: 1, transfer: null, running_sessions: 0, shared_document_repository: null, cloud_federation: null } },
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: "acme/reports" }]),
    "secrets.list": listOf([]),
    "github_installations.list": listOf([LINKED]),
    "repositories.list": listOf(ROWS),
    "sub_patrols.get": { ok: true, item: { project_id: PROJECT, unavailable: null, repositories: [{ repository: "acme/api", value: { mode: "none" }, times: [], change: null }] } },
  });
  await signIn(page, `/p/${PROJECT}/settings?item=repositories`);
  await expect(item(page)).toBeVisible();
}

const item = (page: Page) => projectsPane(page).locator('[data-item="repositories"]');
const row = (page: Page, name: string) => item(page).locator(`[data-repository="${name}"]`);
const buttonIn = (at: Locator, name: string) => at.getByRole("button", { name, exact: true });

test("どの幅でも、行の列の左端がそろい、「⋯」・文書の場所・候補の一覧・巡回を選ぶ欄がはみ出さず、読み上げの検査に通る", async ({ page }) => {
  await open(page);
  const fits = async (scene: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), scene).toBe(true);
    expect(await overflowingLabels(page), scene).toEqual([]);
    expect(await smallTargets(page), scene).toEqual([]);
  };
  const readable = async (scene: string) => expect((await new AxeBuilder({ page }).include('[data-settings="projects"]').analyze()).violations, scene).toEqual([]);
  await expect(item(page).locator("[data-repository]")).toHaveCount(4);
  await expect(row(page, "acme/api").locator('[data-part="document-location"]')).toHaveText("Documents: main: design, docs/guide");
  for (const width of [1280, 800, 390, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(async () => {
      for (const column of [".nd-repository-kind", ".nd-repository-name", ".nd-repository-read", ".nd-menu-button"]) {
        const lefts = await item(page).locator(`[data-repository] ${column}`).evaluateAll((all) => all.map((el) => Math.round(el.getBoundingClientRect().left)));
        expect(lefts, `${column} ${width}`).toHaveLength(4);
        expect(new Set(lefts).size, `${column} ${width}: ${lefts.join()}`).toBe(1);
      }
      await fits(`${width}`);
    }).toPass({ timeout: 5_000 });
    if (width === 390) {
      const [name, read] = await Promise.all([".nd-repository-name", ".nd-repository-read"].map((at) => row(page, "acme/web").locator(at).boundingBox()));
      expect(read!.y).toBeGreaterThanOrEqual(name!.y + name!.height - 1);
      expect(read!.x).toBeCloseTo(name!.x, 0);
    }
  }

  // ここからは、いちばん狭い幅で見る
  const api = row(page, "acme/api");
  await api.locator(".nd-menu-button").click();
  await expect(buttonIn(api, "Change document location")).toBeInViewport();
  await fits("menu");
  await buttonIn(api, "Change document location").click();
  await expect(api.getByRole("textbox").first()).toBeFocused();
  await fits("places");
  await buttonIn(api, "Cancel").click();
  await expect(api.locator(".nd-menu-button")).toBeFocused();
  // サブの巡回は、「選ぶ」の種類と頻度の欄をすべて開く
  const patrol = item(page).locator('[data-patrol="acme/api"]');
  await patrol.getByRole("button").click();
  await patrol.locator('input[type="radio"][value="chosen"]').check();
  for (const box of await patrol.getByRole("checkbox").all()) await box.check();
  await fits("patrol");
  await readable("patrol");
  await item(page).locator('[data-part="quick"] button').click();
  await item(page).getByRole("combobox").press("ArrowDown");
  await fits("candidates");
  await readable("candidates");
});
