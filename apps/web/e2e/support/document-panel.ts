import type { Page } from "@playwright/test";
import { paneled } from "./panel.ts";

/** 文書の一覧を出す。パネルの配置で描く幅では、サイドバーを文書の一覧にする。ほかの幅では、もう出ている */
export async function showDocumentList(page: Page): Promise<void> {
  if (!paneled(page.viewportSize()!)) return;
  const icon = page.locator('[data-activity-item="documents"]');
  // 今の中身のアイコンを押すと畳むので、出ていれば押さない
  if ((await icon.getAttribute("aria-pressed")) !== "true") await icon.click();
}
