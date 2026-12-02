import { expect, type Page } from "@playwright/test";
import type { RouteDef } from "../../src/routes/route-table.ts";

// 描き分けの組とアクセシビリティの検査が開くダミーの mode の URL と、組の始めに端末のデータを消す部品

const DUMMY = "http://localhost:4174";

export const SCENARIOS = ["normal", "empty", "error", "slow", "notFound"] as const;
export const CONNECTIONS = ["online", "offline", "pending"] as const;

export type Scenario = (typeof SCENARIOS)[number];
export type Connection = (typeof CONNECTIONS)[number];

// プロジェクトとスプリントは、生成した見本の ID（packages/contracts/src/operations/samples.ts）にする。
// プロジェクトで絞る一覧のダミーは、見本に無いプロジェクトを 404 にするため（スプリントの一覧 R3 など）
const SAMPLE_PARAMS: Readonly<Record<string, string>> = {
  projectId: "prj_01935b4e-7c2a-7d10-8f3e-00000000a011",
  sprintId: "spr_01935b4e-7c2a-7d10-8f3e-00000000d001",
};
const concrete = (path: string) => path.replace(/:(\w+)/g, (_, name: string) => SAMPLE_PARAMS[name] ?? "x_1");

/** connection を渡さなければ、URL に connection を付けない */
export function comboUrl(route: RouteDef, scenario: Scenario, connection?: Connection): string {
  const q = new URLSearchParams({ scenario });
  if (connection !== undefined) q.set("connection", connection);
  return `${DUMMY}${concrete(route.path)}?${q.toString()}`;
}

// 画面の部品を読み込まない同じオリジンのページ。端末のデータベースを開いた接続を持たないので、消すのを待たされない
const BLANK = `${DUMMY}/__e2e-reset`;

/**
 * 端末のデータベース・ダミーの書き込みの記録（sessionStorage）・失効の世代（localStorage）を消す。
 * 画面を離れて同じオリジンの空のページへ移ってから消す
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

/**
 * slow の遅れ（ダミーの送り手の 2 秒のタイマー）を、実時間で待たずにページの時計を進めて終わらせる。
 * 使う前に page.clock.install() で時計を差し替える（差し替えた時計は、進めなくても実時間で流れる）。
 * 読み出しは続けて起きるので、読み込み中の表示が消えるまで繰り返し進める
 */
export async function releaseSlow(page: Page, message: string): Promise<void> {
  await expect
    .poll(
      async () => {
        await page.clock.runFor(2_000);
        return page.locator('[data-state="loading"]').count();
      },
      { message, timeout: 10_000, intervals: [50] },
    )
    .toBe(0);
}
