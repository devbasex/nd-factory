import type { Page } from "@playwright/test";

export const panelToggle = (page: Page) => page.getByRole("button", { name: "補助パネル", exact: true });

/** 補助パネルを閉じる。会話の横に並ぶ幅では見出しのボタン、会話を覆う幅ではパネルの「閉じる」を押す */
export async function closePanel(page: Page): Promise<void> {
  if (page.viewportSize()!.width >= 1024) await panelToggle(page).click();
  else await page.locator(".nd-panel-head").getByRole("button", { name: "閉じる" }).click();
}
