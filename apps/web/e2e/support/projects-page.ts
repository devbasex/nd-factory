import { expect, type Locator, type Page } from "@playwright/test";

/** 設定の「プロジェクト」（R27・R28）の本文 */
export const projectsPane = (page: Page): Locator => page.locator('main [data-settings="projects"]');

/**
 * プロジェクトの一覧（R27）を、そのチームを先頭にして開き、そのチームの一覧を返す。0 件のオーナーには作成の欄が先に開くので、閉じて一覧を出す。
 * origin はフロントの URL で、省くと baseURL
 */
export async function openProjectList(page: Page, teamId: string, origin = ""): Promise<Locator> {
  await page.goto(`${origin}/projects?team=${teamId}`);
  const list = projectsPane(page).locator(`[data-team="${teamId}"]`);
  const cancel = projectsPane(page).locator(".nd-pane-actions").getByRole("button", { name: "キャンセル", exact: true });
  await expect(list.or(cancel)).toBeVisible();
  if (await cancel.isVisible()) await cancel.click();
  await expect(list).toBeVisible();
  return list;
}
