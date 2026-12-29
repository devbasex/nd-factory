import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { sentIds, snapshotCount } from "./support/device-db.ts";
import { smallTargets } from "./support/measure.ts";
import { paneled, waitingList } from "./support/panel.ts";

// 確定待ち（I4）が、オフラインからつながった後に今の状態と照らして確定するまでを、機能のページから通して確かめる。送り先は生成したサンプルのダミーで、外へは何も送らない。
// 取り下げ・開き直し・つながらない間に押せない操作は test/waiting-app.test.tsx、通知の既読を溜めることは test/screens.test.tsx が確かめる。
// 見本の ID は packages/contracts/src/operations/decisions.ts の見本と同じ。
// 資料の変わった依頼は、approvals.answer の拒む見本（examples.refusals）で 409 version_mismatch を返す。受付の終わった依頼は test/decision-screens.test.tsx が確かめる

const DUMMY = "http://localhost:4174";
const uuid = (n: number) => `01935b4e-7c2a-7d10-8f3e-${n.toString(16).padStart(12, "0")}`;
const OPEN = `apr_${uuid(0xd002)}`;
const CHANGED = `apr_${uuid(0xd052)}`;

const main = (page: Page) => page.locator("main");
const banner = (page: Page) => page.getByRole("status").first();
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });
const waitingRow = (page: Page, id: string) => waitingList(page).locator(`[data-row="${id}"]`);
const sentApprovals = async (page: Page) => (await sentIds(page)).filter((id) => id.startsWith("apr_"));

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

// 承認待ちの一覧から、ids の依頼を 1 件ずつ開いて写しを置き、一覧へ戻る
async function cacheApprovals(page: Page, ids: readonly string[]) {
  await page.goto(`${DUMMY}/approvals`);
  for (const [n, id] of ids.entries()) {
    await waitingRow(page, id).getByRole("link").click();
    await expect(page, `${n + 1} 件目の依頼`).toHaveURL(new RegExp(`/approvals\\?item=approval%3A${id}$`));
    await expect(button(page, "承認"), `${n + 1} 件目の依頼`).toBeVisible();
    // フロントは端末のデータを開く前に読んだ値を先に出すので、写しが置かれるまで待つ
    await expect.poll(() => snapshotCount(page, "approval")).toBe(n + 1);
    await page.goBack();
    await expect(waitingRow(page, id)).toBeVisible();
  }
}

// 開いた設計の承認の詳細で、直す所を書いて変更要求（#2697）
async function requestChanges(page: Page) {
  await button(page, "変更要求").click();
  await main(page).getByRole("textbox").first().fill("作り物の理由");
  await button(page, "変更要求を確定する").click();
}

test("確定待ちは、つながっていない間は確定せず、つながった後に今の状態と合うものだけ確定する", async ({ page, context }) => {
  test.skip(page.viewportSize()!.width === 768, "タブが残る幅と残らない幅で 1 つずつ見る");
  const approvals = [OPEN, CHANGED];
  await cacheApprovals(page, approvals);
  await context.setOffline(true);
  await expect(banner(page)).toContainText("オフライン");
  for (const id of approvals) {
    await waitingRow(page, id).getByRole("link").click();
    await requestChanges(page);
    await expect(main(page)).toContainText("オンラインになってから確定");
    await expect(main(page).locator("[data-answered]")).toHaveCount(0);
    await page.goBack();
  }
  await expect(banner(page)).toContainText("確定待ち 2 件");
  expect(await sentApprovals(page)).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);

  await context.setOffline(false);
  await expect.poll(() => sentApprovals(page)).toEqual(approvals);
  await expect(banner(page)).toContainText("送れなかった操作が 1 件あります");
  await expect(banner(page)).not.toContainText("確定待ち");

  // 今の状態と合う依頼だけが答え済みになり、食い違った依頼はそれぞれの理由を出して、もう一度押せる。
  // 理由は 1 度だけ出す。パネルの配置（640 px 以上）では、理由を書いた詳細のタブがどれも残るので、開き直さなくてもそこに出る
  const kept = paneled(page.viewportSize()!);
  const changed = async () => {
    await expect(main(page)).toContainText("承認資料が変わりました");
    await expect(button(page, "承認")).toBeEnabled();
  };
  if (kept) {
    await changed();
    // 確定した依頼の行は一覧から消え、結果はその詳細のタブに残る
    await expect(waitingRow(page, OPEN)).toHaveCount(0);
    await page.locator(`.nd-panels [data-layout-panel="waiting:approval:${OPEN}"]`).click();
  } else await waitingRow(page, OPEN).getByRole("link").click();
  await expect(main(page).locator('[data-part="answered-notice"]')).toContainText("回答済み");
  if (!kept) await page.goBack();
  if (!kept) {
    await waitingRow(page, CHANGED).getByRole("link").click();
    await changed();
  }

  // 拒まれた件は、再読み込みの後も入力した文を読め、確認の後に破棄できる
  await page.reload();
  await expect(banner(page)).toContainText("送れなかった操作が 1 件あります");
  await banner(page).getByRole("button", { name: "内容を確認する", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "送れなかった操作" });
  await expect(dialog.getByText("作り物の理由")).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);
  await dialog.getByRole("button", { name: "破棄する" }).click();
  await page.getByRole("dialog", { name: "この操作を破棄しますか" }).getByRole("button", { name: "破棄する" }).click();
  await expect(page.getByText("送れなかった操作が")).toHaveCount(0);
});
