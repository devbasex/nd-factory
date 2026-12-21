import type { Page } from "@playwright/test";

/** 文書の一覧を出す。パネルの配置で描く幅では、文書のパネルの先頭のタブを選ぶ。ほかの幅では、もう出ている */
export async function showDocumentList(page: Page): Promise<void> {
  if (page.viewportSize()!.width >= 1024) await page.locator('.nd-panels [data-layout-tab="documents"]').click();
}
