import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { smallTargets } from "./support/measure.ts";

// R16 承認待ちの一覧を、生成したサンプルのダミーで通して確かめる（#28 の受け入れ条件 7）。
// 見本の ID は packages/contracts/src/operations/decisions.ts・sprints.ts の見本と同じ

const DUMMY = "http://localhost:4174";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d002";
const ORG_STOPPED = "org_01935b4e-7c2a-7d10-8f3e-00000000c003";

const section = (page: Page, name: string) => page.locator(`main [data-section="${name}"]`);

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test("止まったオーガナイザー・人を待つもの・動いているスプリントの順に節を出し、人を待つものは待ち始めた古い順に並ぶ", async ({ page }) => {
  await page.goto(`${DUMMY}/approvals`);
  await expect(section(page, "stopped")).toBeVisible();
  await expect(section(page, "waiting").locator("[data-row]").first()).toBeVisible();
  await expect(section(page, "sprints").locator("[data-row]").first()).toBeVisible();
  expect(await page.locator("main [data-section]").evaluateAll((all) => all.map((e) => e.getAttribute("data-section")))).toEqual([
    "stopped",
    "waiting",
    "sprints",
  ]);
  const since = await section(page, "waiting")
    .locator("[data-row]")
    .evaluateAll((all) => all.map((e) => Date.parse(e.querySelector("time")?.getAttribute("datetime") ?? "")));
  expect(since.length).toBeGreaterThan(2);
  expect(since).toEqual([...since].sort((a, b) => a - b));
  expect(await smallTargets(page)).toEqual([]);
});

test("人を待つ行を押すと承認の詳細へ移り、押した行の通知の既読が送る列に置かれる", async ({ page }) => {
  // connection=pending の端末は送れないままなので、置いた件が送る列に残る（確定待ちの 1 件が初めから入っている）
  await page.goto(`${DUMMY}/approvals?connection=pending`);
  await expect.poll(() => outboxCount(page)).toBe(1);
  const row = section(page, "waiting").locator(`[data-row="${APPROVAL}"]`);
  await expect(row.locator("[data-unread]")).toBeVisible();
  await row.getByRole("link").click();
  await expect(page).toHaveURL(`${DUMMY}/p/${PROJECT_A}/approvals/${APPROVAL}`);
  await expect.poll(() => outboxCount(page)).toBe(2);
});

// ダミーの organizers.get は行を ID で選ばないので、開いた会話の見出しの中身はここでは確かめない
test("止まったオーガナイザーの行を押すと、その会話を開く", async ({ page }) => {
  await page.goto(`${DUMMY}/approvals`);
  await section(page, "stopped").locator(`[data-row="${ORG_STOPPED}"]`).getByRole("link").click();
  await expect(page).toHaveURL(`${DUMMY}/p/${PROJECT_A}/organizers/${ORG_STOPPED}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("オーガナイザーの会話");
});

test("動いているスプリントの行を押すと、スプリントの詳細へ移る", async ({ page }) => {
  await page.goto(`${DUMMY}/approvals`);
  const link = section(page, "sprints").locator("[data-row]").first().getByRole("link");
  const href = (await link.getAttribute("href")) ?? "";
  expect(href).toMatch(/^\/p\/prj_[^/]+\/sprints\/spr_/);
  await link.click();
  await expect(page).toHaveURL(`${DUMMY}${href}`);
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
