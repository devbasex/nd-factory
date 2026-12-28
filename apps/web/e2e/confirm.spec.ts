import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { sentIds, snapshotCount, snapshotKinds } from "./support/device-db.ts";
import { smallTargets } from "./support/measure.ts";
import { paneled, waitingList } from "./support/panel.ts";

// 確定待ち（I4）と、つながっていないときの 3 つの区分を、機能のページから通して確かめる。送り先は生成したサンプルのダミーで、外へは何も送らない。
// 見本の ID は packages/contracts/src/operations/samples.ts・decisions.ts・notices.ts の見本と同じ。
// 受付の終わった依頼と資料の変わった依頼は、approvals.answer の拒む見本（examples.refusals）で 409 state_mismatch・version_mismatch を返す

const DUMMY = "http://localhost:4174";
const uuid = (n: number) => `01935b4e-7c2a-7d10-8f3e-${n.toString(16).padStart(12, "0")}`;
const PROJECT_A = `prj_${uuid(0xa011)}`;
const OPEN = `apr_${uuid(0xd002)}`;
const CLOSED = `apr_${uuid(0xd042)}`;
const CHANGED = `apr_${uuid(0xd052)}`;
// 見本の手元の会話（packages/contracts/src/operations/local-sessions.ts の見本と同じ）
const SESSION = `/m/mch_${uuid(0xe201)}/c/dev-1-a1b2c3/sessions/organizer-1`;
// 承認待ちの一覧で、押すと既読にする通知（承認の依頼 OPEN の未読の通知）
const NOTICE_OPEN = `ntc_${uuid(0xf001)}`;

const main = (page: Page) => page.locator("main");
const banner = (page: Page) => page.getByRole("status").first();
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });
const waitingRow = (page: Page, id: string) => waitingList(page).locator(`[data-row="${id}"]`);
const sentWith = async (page: Page, prefix: string) => (await sentIds(page)).filter((id) => id.startsWith(prefix));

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
  const approvals = [OPEN, CLOSED, CHANGED];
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
  await expect(banner(page)).toContainText("確定待ち 3 件");
  expect(await sentWith(page, "apr_")).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);

  await context.setOffline(false);
  await expect.poll(() => sentWith(page, "apr_")).toEqual(approvals);
  await expect(banner(page)).toContainText("送れなかった操作が 2 件あります");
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
  await waitingRow(page, CLOSED).getByRole("link").click();
  await expect(main(page)).toContainText("この依頼はもう回答を待っていません");
  await expect(main(page).locator("[data-answered]")).toHaveCount(0);
  await page.goBack();
  if (!kept) {
    await waitingRow(page, CHANGED).getByRole("link").click();
    await changed();
  }

  // 拒まれた件は、再読み込みの後も入力した文を読め、確認の後に破棄できる
  await page.reload();
  await expect(banner(page)).toContainText("送れなかった操作が 2 件あります");
  await banner(page).getByRole("button", { name: "内容を確認する", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "送れなかった操作" });
  await expect(dialog.getByText("作り物の理由")).toHaveCount(2);
  expect(await smallTargets(page)).toEqual([]);
  await dialog.getByRole("button", { name: "破棄する" }).first().click();
  await page.getByRole("dialog", { name: "この操作を破棄しますか" }).getByRole("button", { name: "破棄する" }).click();
  await expect(banner(page)).toContainText("送れなかった操作が 1 件あります");
});

test("つながっていないとき、つながってから押す操作は押せず、キャッシュして送る操作は溜めて送る", async ({ page, context }) => {
  // 承認待ちの一覧は、「承認待ち・問い合わせ」の入口からページを読み直さずに開く。640 px 以上ではサイドバーに出て、会話を見たまま。640 px 未満ではページ（R16）へ移る
  const paned = page.viewportSize()!.width >= 640;
  const bell = page.locator('[data-nav="waiting"]:visible');
  const row = waitingRow(page, OPEN);
  const unread = row.locator("[data-unread]");
  // つながってから押す操作は、会話（R17）の文の欄の「送る」で確かめる
  await page.goto(`${DUMMY}${SESSION}`);
  const send = button(page, "送る");
  // 欄が空の間は押せないので、文を入れて確かめてから戻す
  const field = page.locator(".nd-composer textarea");
  await field.fill("確かめ");
  await expect(send).toBeEnabled();
  await field.fill("");
  // フロントは端末のデータへ置く前に読んだ値を先に出す。写しが置かれる前に移ると、外れたページの応答は写しに残らず、
  // つながっていない間に戻った会話が「つながると読めます」になる。一覧と会話の写しが置かれてから移る
  await expect.poll(() => snapshotKinds(page)).toEqual(expect.arrayContaining(["local-sessions", "local-messages"]));
  await bell.click();
  await expect(unread).toBeVisible();
  await expect.poll(() => snapshotCount(page, "notices")).toBe(1);

  await context.setOffline(true);
  // ページを読み直さずに（履歴で）会話へ戻る
  if (!paned) await page.goBack();
  await expect(send).toBeDisabled();
  // 押せない理由は注記で確かめる。has の中の locator は箱の中から探すので、main から始めない
  await expect(main(page).locator(".nd-button-box", { has: page.getByRole("button", { name: "送る", exact: true }) }).getByText("オンラインになると使えます")).toBeVisible();
  await expect(send).toHaveAccessibleDescription("オンラインになると使えます");
  // 承認待ちの一覧で依頼の行を押すと、通知の既読が送る列に溜まる。
  // 押す前に、写しから未読の印が出るのを待つ（未読と分かる前に押した行は既読を送らない）
  await bell.click();
  await expect(unread).toBeVisible();
  await row.getByRole("link").click();
  await page.goBack();
  await expect(banner(page)).toContainText("オフライン");
  expect(await sentWith(page, "ntc_")).toEqual([]);

  await context.setOffline(false);
  await expect.poll(() => sentWith(page, "ntc_")).toEqual([NOTICE_OPEN]);
});

test("connection=pending は確定待ちが 1 件ある状態で、取り下げると消える", async ({ page }) => {
  await page.goto(`${DUMMY}/p/${PROJECT_A}/approvals/${OPEN}?connection=pending`);
  await expect(banner(page)).toContainText("確定待ち 1 件");
  await expect(main(page)).toContainText("オンラインになってから確定");
  await button(page, "取り下げる").click();
  await expect(page.getByText("確定待ち 1 件")).toHaveCount(0);
  await expect(button(page, "承認")).toBeVisible();
});

test("connection=offline で押した確定待ちは、開き直しても残る", async ({ page }) => {
  // 写しを置いてから、つながっていない端末として開き直す
  const detail = `${DUMMY}/p/${PROJECT_A}/approvals/${OPEN}`;
  await page.goto(detail);
  await expect(button(page, "承認")).toBeVisible();
  await expect.poll(() => snapshotCount(page, "approval")).toBe(1);
  await page.goto(`${detail}?connection=offline`);
  await expect(banner(page)).toContainText("オフライン");
  await button(page, "承認").click();
  await expect(banner(page)).toContainText("確定待ち 1 件");
  await expect(main(page)).toContainText("オンラインになってから確定");
  await page.reload();
  await expect(banner(page)).toContainText("確定待ち 1 件");
  await expect(main(page)).toContainText("オンラインになってから確定");
});
