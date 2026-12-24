import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { smallTargets } from "./support/measure.ts";
import { waitingList } from "./support/panel.ts";

// R16 承認待ち・問い合わせを、生成したサンプルのダミーで通して確かめる（#28 の受け入れ条件 7）。
// 見本の ID は packages/contracts/src/operations/decisions.ts の見本と同じ

const DUMMY = "http://localhost:4174";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d002";

const section = (page: Page, name: string) => waitingList(page).locator(`[data-section="${name}"]`);

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test("自分の答えを待つもの・ほかの人の答えを待つものの順に節を出し、待ち始めた古い順に並ぶ", async ({ page }) => {
  await page.goto(`${DUMMY}/approvals`);
  await expect(section(page, "waiting").locator("[data-row]").first()).toBeVisible();
  expect(await waitingList(page).locator("[data-section]").evaluateAll((all) => all.map((e) => e.getAttribute("data-section")))).toEqual([
    "waiting",
    "others",
  ]);
  const since = await section(page, "waiting")
    .locator("[data-row]")
    .evaluateAll((all) => all.map((e) => Date.parse(e.querySelector("time")?.getAttribute("datetime") ?? "")));
  expect(since.length).toBeGreaterThan(1);
  expect(since).toEqual([...since].sort((a, b) => a - b));
  expect(await smallTargets(page)).toEqual([]);
});

test("人を待つ行を押すと同じページで材料が開き、押した行の通知の既読が送る列に置かれる", async ({ page }) => {
  // connection=pending の端末は送れないままなので、置いた件が送る列に残る（確定待ちの 1 件が初めから入っている）
  await page.goto(`${DUMMY}/approvals?connection=pending`);
  await expect.poll(() => outboxCount(page)).toBe(1);
  const row = waitingList(page).locator(`[data-row="${APPROVAL}"]`);
  await expect(row.locator("[data-unread]")).toBeVisible();
  await row.getByRole("link").click();
  await expect(page).toHaveURL(/\/approvals\?.*item=approval%3A/);
  await expect.poll(() => outboxCount(page)).toBe(2);
});

test("一覧を開いた直後に、写しが置かれるのを待たずに人を待つ行を押しても、材料と答えのボタンが出る", async ({ page }) => {
  await page.goto(`${DUMMY}/approvals`);
  await waitingList(page).locator(`[data-row="${APPROVAL}"]`).getByRole("link").click();
  await expect(page).toHaveURL(/\/approvals\?item=approval%3A/);
  await expect(button(page, "承認")).toBeVisible();
});

test("通知を押して開く URL は、「承認待ち・問い合わせ」のその行の詳細を開き、もう待っていない行は「もう待っていない」と出す（#1329）", async ({ page }) => {
  await page.goto(`${DUMMY}/approvals?${new URLSearchParams({ item: `approval:${APPROVAL}`, notice: "ntc_01935b4e-7c2a-7d10-8f3e-00000000f001" })}`);
  await expect(button(page, "承認")).toBeVisible();
  await page.goto(`${DUMMY}/approvals?${new URLSearchParams({ item: "failure:mch_01935b4e-7c2a-7d10-8f3e-00000000dfff/dev-1/api#1" })}`);
  await expect(page.locator('main [data-part="detail"]')).toContainText("もう回答や対処を待っていません");
});

const approvalUrl = (query = "") => `${DUMMY}/p/${PROJECT_A}/approvals/${APPROVAL}${query}`;
const button = (page: Page, name: string) => page.locator("main").getByRole("button", { name, exact: true });

test("承認の詳細は、ハッシュ値を出さず（#1488）、「承認」の 1 手で答え済みになる", async ({ page }) => {
  await page.goto(approvalUrl());
  await expect(page.locator("main [data-material]")).toBeVisible();
  await expect(page.locator("main")).not.toContainText("3f9a1c7e");
  await expect(page.locator("main")).not.toContainText("ハッシュ値");
  expect(await smallTargets(page)).toEqual([]);
  await button(page, "承認").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("main [data-answered]")).toContainText("承認");
  await expect(page.locator("main")).toContainText("回答は受け付けました。実行へ渡しています");
  await expect(page.locator("main [data-answers]")).toHaveCount(0);
});

test("理由が空の却下は「却下する理由を書いてください」を出して確定しない", async ({ page }) => {
  await page.goto(approvalUrl());
  await button(page, "却下").click();
  await button(page, "却下を確定する").click();
  await expect(page.locator("main")).toContainText("却下する理由を入力してください");
  await expect(page.locator("main [data-answered]")).toHaveCount(0);
  expect(await smallTargets(page)).toEqual([]);
});

test("資料が変わった 409 は「承認資料が変わりました」を出し、もう一度押せる", async ({ page }) => {
  await page.goto(approvalUrl("?failure=version_mismatch"));
  await button(page, "承認").click();
  await expect(page.locator("main")).toContainText("承認資料が変わりました");
  await expect(button(page, "承認")).toBeEnabled();
});

test("つながっていないときの承認は確定待ちになり、取り下げると答える前に戻る", async ({ page, context }) => {
  await page.goto(approvalUrl());
  await expect(button(page, "承認")).toBeVisible();
  // フロントは端末のデータを開く前に読んだ値を先に出すので、写しが置かれてから切る
  await expect.poll(() => snapshotKinds(page)).toContain("approval");
  await context.setOffline(true);
  await button(page, "承認").click();
  await expect(page.locator("main")).toContainText("オンラインになってから確定");
  await expect(page.locator("main")).toContainText("期限");
  await expect(page.locator("main [data-answers]")).toHaveCount(0);
  expect(await smallTargets(page)).toEqual([]);
  await page.locator("main").getByRole("button", { name: "取り下げる", exact: true }).click();
  await expect(button(page, "承認")).toBeVisible();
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

// 端末のデータベースの送る列の件数。データベースか保存先がまだ無ければ -1
const outboxCount = (page: Page) =>
  page.evaluate(async () => {
    if (!(await indexedDB.databases()).some((db) => db.name === "nd-device")) return -1;
    return new Promise<number>((resolve, reject) => {
      const open = indexedDB.open("nd-device");
      open.onerror = () => reject(open.error ?? new Error("開けない"));
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains("outbox")) {
          db.close();
          resolve(-1);
          return;
        }
        const count = db.transaction("outbox").objectStore("outbox").count();
        count.onerror = () => reject(count.error ?? new Error("数えられない"));
        count.onsuccess = () => {
          db.close();
          resolve(count.result);
        };
      };
    });
  });
