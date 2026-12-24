import type { Page } from "@playwright/test";
import { paneled } from "./panel.ts";

/** 文書の一覧を出す。パネルの配置で描く幅では、文書のパネルの先頭のタブを選ぶ。ほかの幅では、もう出ている */
export async function showDocumentList(page: Page): Promise<void> {
  if (paneled(page.viewportSize()!)) await page.locator('.nd-panels [data-layout-tab="documents"]').click();
}
