import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { ROUTES } from "../src/routes/route-table.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";

// ルートマップの全部のルートを、幅ごとに開いて、はみ出しと押せる要素の大きさを測る一律の検査。
// ルートごとの中身の描き分けは apps/web/test/all-pages.test.tsx、古い URL と戻り先は frame-app.test.tsx・boot.test.ts が見る

const DUMMY = "http://localhost:4174";
const concrete = (path: string) => path.replace(/:\w+\??/g, "x_1");

const TITLES: Record<string, string> = {
  R1: "サインイン",
  R2: "セッション",
  R6: "承認の詳細",
  R9: "設定",
  R14: "設定",
  R16: "承認待ち・問い合わせ",
  R17: "セッション",
  R18: "セットアップ",
  R19: "設定",
  R20: "PC を登録",
  R22: "文書",
  R23: "設定",
  R24: themesGetDoc.normal[0]!.item.name,
  R25: "過去のセッション",
  R26: "設定",
  R27: "設定",
  R28: "設定",
  R29: "PC の Chrome の接続",
  R30: "ヘルプ",
  R31: "Google への接続",
};
/** 開いた後のルート。640 px 以上では、R6 は R16 の ?item= の URL にそろい、承認待ちの詳細のタブで開く（docs/nd-factory/panel-layout-waiting.md の「詳細の URL と戻る」） */
const shownAs = (id: string, page: Page): string => (id === "R6" && page.viewportSize()!.width >= 640 ? "R16" : id);

for (const route of ROUTES) {
  test(`${route.id} ${route.path} を直に開くとページが出て、押せる要素は下限の大きさ以上で、ボタンと見出しの文言も画面も横にはみ出さない`, async ({ page }) => {
    await page.goto(`${DUMMY}${concrete(route.path)}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(TITLES[shownAs(route.id, page)]!);
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
    expect(await smallTargets(page)).toEqual([]);
    expect(await overflowingLabels(page)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}
