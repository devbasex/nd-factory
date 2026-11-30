import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { smallTargets } from "./support/measure.ts";

// R3 スプリントの一覧と R5 スプリントの詳細を、生成したサンプルのダミーで通して確かめる（#28 の受け入れ条件 9・11）。
// 見本の ID は packages/contracts/src/operations/sprints.ts・sprint-samples.ts の見本と同じ

const DUMMY = "http://localhost:4174";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const SPRINT_A = "spr_01935b4e-7c2a-7d10-8f3e-00000000d001";

const listUrl = `${DUMMY}/p/${PROJECT_A}`;
const detailUrl = `${DUMMY}/p/${PROJECT_A}/sprints/${SPRINT_A}`;
const main = (page: Page) => page.locator("main");
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test("スプリントの一覧は、行に題・状態のバッジ・時刻を出し、「始める」へのリンクを持ち、行を押すと詳細を開く", async ({ page }) => {
  await page.goto(listUrl);
  const row = main(page).locator(`[data-row="${SPRINT_A}"]`);
  await expect(row).toContainText("ログイン画面の課題を進める");
  await expect(row.locator(".nd-badge")).toContainText("動いている");
  await expect(row.locator("time")).toHaveAttribute("datetime", /^2026-/);
  await expect(main(page).getByRole("link", { name: "スプリントを始める" }).first()).toHaveAttribute("href", `/p/${PROJECT_A}/start`);
  expect(await smallTargets(page)).toEqual([]);
  await row.getByRole("link").click();
  await expect(page).toHaveURL(detailUrl);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("スプリントの詳細");
});

test("スプリントの詳細は、見出し・人を待つもの・レーン・新しい順の 50 件の進捗の事象と読み足しを出す", async ({ page }) => {
  await page.goto(detailUrl);
  await expect(main(page).locator("[data-heading] h2")).toHaveText("ログイン画面の課題を進める");
  await expect(main(page).locator("[data-heading]")).toContainText("サービスの実行環境");
  await expect(main(page).locator('[data-section="waiting"] [data-row]').first()).toBeVisible();
  await expect(main(page).locator("[data-lane]")).toHaveCount(3);
  await expect(main(page).locator("[data-event]")).toHaveCount(50);
  const times = await main(page)
    .locator("[data-event] time")
    .evaluateAll((all) => all.map((e) => Date.parse(e.getAttribute("datetime") ?? "")));
  expect(times).toEqual([...times].sort((a, b) => b - a));
  await expect(button(page, "古い事象を読む")).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);
});

test("「取り消す」は止まるレーンの数と取り消せないことを確認のダイアログで出してから確定する", async ({ page }) => {
  await page.goto(detailUrl);
  await button(page, "取り消す").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("2 本のレーンが止まります");
  await expect(dialog).toContainText("元に戻せません");
  await dialog.getByRole("button", { name: "やめる", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(main(page).locator("[data-heading]")).toContainText("動いている");
  await button(page, "取り消す").click();
  await page.getByRole("dialog").getByRole("button", { name: "取り消す", exact: true }).click();
  await expect(main(page)).toContainText("取り消しました");
  await expect(main(page).locator("[data-heading] .nd-badge")).toContainText("取り消した");
  await expect(button(page, "取り消す")).toHaveCount(0);
});

test("つながっていないときの取り消しは、確認のダイアログの後に確定待ちになり、取り下げると元に戻る", async ({ page, context }) => {
  await page.goto(detailUrl);
  await expect(main(page).locator("[data-lane]")).toHaveCount(3);
  // 画面は端末のデータを開く前に読んだ値を先に出すので、写しが置かれてから切る
  await expect.poll(() => snapshotKinds(page)).toContain("sprint");
  await context.setOffline(true);
  await button(page, "取り消す").click();
  await page.getByRole("dialog").getByRole("button", { name: "取り消す", exact: true }).click();
  await expect(main(page)).toContainText("つながってから確定");
  await expect(main(page)).toContainText("期限");
  await expect(button(page, "取り消す")).toHaveCount(0);
  expect(await smallTargets(page)).toEqual([]);
  await button(page, "取り下げる").click();
  await expect(button(page, "取り消す")).toBeVisible();
});

// 端末のデータベースにある写しの種類。データベースか保存先がまだ無ければ空
const snapshotKinds = (page: Page) =>
  page.evaluate(async () => {
    if (!(await indexedDB.databases()).some((db) => db.name === "nd-device")) return [];
    return new Promise<string[]>((resolve, reject) => {
      const open = indexedDB.open("nd-device");
      open.onerror = () => reject(open.error ?? new Error("開けない"));
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains("snapshots")) {
          db.close();
          resolve([]);
          return;
        }
        const rows = db.transaction("snapshots").objectStore("snapshots").getAll();
        rows.onerror = () => {
          db.close();
          reject(rows.error ?? new Error("読めない"));
        };
        rows.onsuccess = () => {
          db.close();
          resolve((rows.result as { kind: string }[]).map((row) => row.kind));
        };
      };
    });
  });
