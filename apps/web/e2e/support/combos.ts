import { expect, type Page } from "@playwright/test";
import type { RouteDef } from "../../src/routes/route-table.ts";

// アクセシビリティの検査が開くダミーの mode の URL と、組の始めに端末のデータを消す部品

const DUMMY = "http://localhost:4174";

export type Scenario = "normal" | "empty" | "error" | "notFound";

// プロジェクトは、生成した見本の ID（packages/contracts/src/operations/samples.ts）にする。
// プロジェクトで絞る読み出しのダミーは、見本に無いプロジェクトを 404 にするため
const SAMPLE_PARAMS: Readonly<Record<string, string>> = {
  projectId: "prj_01935b4e-7c2a-7d10-8f3e-00000000a011",
};
const concrete = (path: string) => path.replace(/:(\w+)\??/g, (_, name: string) => SAMPLE_PARAMS[name] ?? "x_1");

export function comboUrl(route: RouteDef, scenario: Scenario): string {
  return `${DUMMY}${concrete(route.path)}?scenario=${scenario}`;
}

// フロントの部品を読み込まない同じオリジンのページ。端末のデータベースを開いた接続を持たないので、消すのを待たされない
const BLANK = `${DUMMY}/__e2e-reset`;

/**
 * 端末のデータベース・ダミーの書き込みの記録（sessionStorage）・失効の世代（localStorage）を消す。
 * ページを離れて同じオリジンの空のページへ移ってから消す
 */
export async function resetDevice(page: Page): Promise<void> {
  await page.route(BLANK, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>reset</title>" }));
  await page.goto(BLANK);
  await page.evaluate(async () => {
    sessionStorage.clear();
    localStorage.clear();
    const names = (await indexedDB.databases()).flatMap((db) => (db.name === undefined ? [] : [db.name]));
    await Promise.all(
      names.map(
        (name) =>
          new Promise<void>((resolve, reject) => {
            const request = indexedDB.deleteDatabase(name);
            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error ?? new Error(`消せない: ${name}`));
          }),
      ),
    );
  });
}

/** 読み込み中の表示が消えるまで待つ */
export async function settled(page: Page, message: string): Promise<void> {
  await expect(page.locator('[data-state="loading"]'), message).toHaveCount(0, { timeout: 10_000 });
}
