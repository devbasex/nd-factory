import type { Page } from "@playwright/test";

/** パネルの配置で描く、いちばん狭い幅（px）。フロントの PANELS_MEDIA（src/ui/panels.ts）と同じ */
export const PANELS_MIN_WIDTH = 640;

/**
 * パネルの配置で描く幅か。会話の横にパネルが並ぶ幅か・組を分けられる幅かは、これでなく 1024 px と比べる
 * （docs/nd-factory/panel-layout.md の「幅ごとの形」）
 */
export const paneled = ({ width }: { width: number }): boolean => width >= PANELS_MIN_WIDTH;

/** 会話の見出しの、横のパネルを開くボタン。パネルの配置で描く幅では「進捗」、ほかの幅では「補助パネル」 */
export const panelToggle = (page: Page) => page.getByRole("button", { name: paneled(page.viewportSize()!) ? "進捗" : "補助パネル", exact: true });

/** パネルの配置の、種類ごとのタブ */
export const layoutTab = (page: Page, kind: string) => page.locator(`.nd-panels .dv-tab:has([data-layout-tab="${kind}"])`);

/** 2 列の形で、横のパネルの後ろに隠れた会話のタブを選ぶ。会話が見えているほかの幅では何もしない */
export async function showChat(page: Page): Promise<void> {
  const size = page.viewportSize()!;
  if (paneled(size) && size.width < 1024) await layoutTab(page, "chat").click();
}

/** 会話の横に開いたパネルを閉じる。パネルの配置で描く幅では選んでいるタブの「×」、ほかの幅ではパネルの「閉じる」を押す */
export async function closePanel(page: Page): Promise<void> {
  if (paneled(page.viewportSize()!)) await page.locator('.nd-panels .dv-active-tab :is([data-layout-tab="progress"], [data-layout-tab="waiting"], [data-layout-tab="editor"]) .dv-default-tab-action').click();
  else await page.locator(".nd-panel-head").getByRole("button", { name: "閉じる" }).click();
}

/** 承認待ちの一覧の入れ物。サイドバーを横に並べる幅（640 px 以上）ではサイドバーか動かした先のパネル、狭い幅ではページ */
export const waitingList = (page: Page) => page.locator(page.viewportSize()!.width >= 640 ? ".nd-side-approvals" : "main");

/** 承認待ちの一覧の、自分の回答を待つ行。押すと、材料は main に出る */
export const waitingRows = (page: Page) => waitingList(page).locator('[data-section="waiting"] [data-row]');
