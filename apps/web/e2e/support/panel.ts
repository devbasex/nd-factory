import type { Page } from "@playwright/test";

/** 会話の見出しの、横のパネルを開くボタン。パネルの配置で描く幅（1024 px 以上）では「進捗」、ほかの幅では「補助パネル」 */
export const panelToggle = (page: Page) => page.getByRole("button", { name: page.viewportSize()!.width >= 1024 ? "進捗" : "補助パネル", exact: true });

/** パネルの配置の、種類ごとのタブ */
export const layoutTab = (page: Page, kind: string) => page.locator(`.nd-panels .dv-tab:has([data-layout-tab="${kind}"])`);

/** 会話の横に開いた補助パネルを閉じる。パネルの配置で描く幅では選んでいるタブの「×」、ほかの幅ではパネルの「閉じる」を押す */
export async function closePanel(page: Page): Promise<void> {
  if (page.viewportSize()!.width >= 1024) await page.locator('.nd-panels .dv-active-tab :is([data-layout-tab="progress"], [data-layout-tab="waiting"], [data-layout-tab="editor"]) .dv-default-tab-action').click();
  else await page.locator(".nd-panel-head").getByRole("button", { name: "閉じる" }).click();
}
