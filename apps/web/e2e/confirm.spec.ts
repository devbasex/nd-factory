import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { sentIds, snapshotCount } from "./support/device-db.ts";
import { smallTargets } from "./support/measure.ts";

// 確定待ち（I4）と、つながっていないときの 3 つの区分を、機能の画面から通して確かめる。送り先は生成したサンプルのダミーで、外へは何も送らない。
// 見本の ID は packages/contracts/src/operations/samples.ts・decisions.ts・notices.ts・sprints.ts の見本と同じ。
// 受付の終わった依頼と資料の変わった依頼は、approvals.answer の拒む見本（examples.refusals）で 409 state_mismatch・version_mismatch を返す

const DUMMY = "http://localhost:4174";
const uuid = (n: number) => `01935b4e-7c2a-7d10-8f3e-${n.toString(16).padStart(12, "0")}`;
const PROJECT_A = `prj_${uuid(0xa011)}`;
const SPRINT_A = `spr_${uuid(0xd001)}`;
const OPEN = `apr_${uuid(0xd002)}`;
const CLOSED = `apr_${uuid(0xd042)}`;
const CHANGED = `apr_${uuid(0xd052)}`;
const QUESTION_A = `qst_${uuid(0xd003)}`;
// 見本の動いているオーガナイザー（packages/contracts/src/operations/organizers.ts の見本と同じ）
const ORGANIZER_ACTIVE = `org_${uuid(0xc001)}`;
// 承認待ちの一覧で、押すと既読にする通知（承認の依頼 OPEN と問い QUESTION_A の未読の通知）
const NOTICE_OPEN = `ntc_${uuid(0xf001)}`;
const NOTICE_QUESTION = `ntc_${uuid(0xf002)}`;

const main = (page: Page) => page.locator("main");
const banner = (page: Page) => page.getByRole("status").first();
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });
const waitingRow = (page: Page, id: string) => main(page).locator(`[data-section="waiting"] [data-row="${id}"]`);
const sentWith = async (page: Page, prefix: string) => (await sentIds(page)).filter((id) => id.startsWith(prefix));

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

// 承認待ちの一覧から、ids の依頼の詳細を 1 件ずつ開いて写しを置き、一覧へ戻る
async function cacheApprovals(page: Page, ids: readonly string[]) {
  await page.goto(`${DUMMY}/approvals`);
  // 開いた直後に行を押すと、端末のデータの準備の前に詳細が「見つからない」を出すことがあるため、一覧の写しが置かれてから押す
  await expect.poll(() => snapshotCount(page, "approvals-list")).toBeGreaterThan(0);
  for (const [n, id] of ids.entries()) {
    await waitingRow(page, id).getByRole("link").click();
    await expect(page, `${n + 1} 件目の依頼`).toHaveURL(new RegExp(`/approvals/${id}$`));
    await expect(button(page, "承認する"), `${n + 1} 件目の依頼`).toBeVisible();
    // 画面は端末のデータを開く前に読んだ値を先に出すので、写しが置かれるまで待つ
    await expect.poll(() => snapshotCount(page, "approval")).toBe(n + 1);
    await page.goBack();
    await expect(waitingRow(page, id)).toBeVisible();
  }
}

// 開いた承認の詳細で、理由を書いて差し戻す
async function requestChanges(page: Page) {
  await button(page, "差し戻す").click();
  await main(page).getByRole("textbox").first().fill("作り物の理由");
  await button(page, "差し戻しを確定する").click();
}

test("確定待ちは、つながっていない間は確定せず、つながった後に今の状態と合うものだけ確定する", async ({ page, context }) => {
  const approvals = [OPEN, CLOSED, CHANGED];
  await cacheApprovals(page, approvals);
  await context.setOffline(true);
  await expect(banner(page)).toContainText("つながっていません");
  for (const id of approvals) {
    await waitingRow(page, id).getByRole("link").click();
    await requestChanges(page);
    await expect(main(page)).toContainText("つながってから確定");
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

  // 今の状態と合う依頼だけが答え済みになり、食い違った依頼はそれぞれの理由を出して、もう一度押せる
  await waitingRow(page, OPEN).getByRole("link").click();
  await expect(main(page).locator("[data-answered]")).toContainText("差し戻す");
  await page.goBack();
  await waitingRow(page, CLOSED).getByRole("link").click();
  await expect(main(page)).toContainText("この依頼はもう答えを待っていません");
  await expect(main(page).locator("[data-answered]")).toHaveCount(0);
  await page.goBack();
  await waitingRow(page, CHANGED).getByRole("link").click();
  await expect(main(page)).toContainText("承認資料が変わりました");
  await expect(button(page, "承認する")).toBeEnabled();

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

test("つながっていないとき、つながってから押す操作は押せず、キャッシュして送る操作は溜めた順に送る", async ({ page, context }) => {
  const nav = (name: string) => page.getByRole("navigation").getByRole("link", { name, exact: true }).first();
  const unread = (id: string) => waitingRow(page, id).locator("[data-unread]");
  // つながってから押す操作は、R15 の会話の見出しの「終える」で確かめる（R2 は #4 から区画の印でオーガナイザーを読まず、
  // 「オーガナイザーを立てる」を出さない。#10・#399 が区画を読むに替えるまで）
  await page.goto(`${DUMMY}/p/${PROJECT_A}/organizers/${ORGANIZER_ACTIVE}`);
  const end = button(page, "終える");
  await expect(end).toBeEnabled();
  // 画面は端末のデータへ置く前に読んだ値を先に出す。写しが置かれる前に移ると、外れた画面の応答は写しに残らず、
  // つながっていない間に戻った会話が「つながると読めます」になる。会話と見出しの写しが置かれてから移る
  await expect.poll(() => snapshotCount(page, "organizers")).toBe(1);
  await expect.poll(() => snapshotCount(page, "organizer-messages")).toBe(1);
  await nav("承認待ち").click();
  await expect(unread(QUESTION_A)).toBeVisible();
  await expect.poll(() => snapshotCount(page, "notices")).toBe(1);

  await context.setOffline(true);
  // 画面を読み直さずに（履歴で）会話へ戻る
  await page.goBack();
  await expect(end).toBeDisabled();
  // 押せない理由は注記で確かめる。has の中の locator は箱の中から探すので、main から始めない
  await expect(main(page).locator(".nd-button-box", { has: page.getByRole("button", { name: "終える", exact: true }) }).getByText("つながると使えます")).toBeVisible();
  await expect(end).toHaveAccessibleDescription("つながると使えます");
  // 承認待ちの一覧で、問いの行と依頼の行をこの順に押すと、それぞれの通知の既読が送る列に溜まる。
  // 押す前に、写しから未読の印が出るのを待つ（未読と分かる前に押した行は既読を送らない）
  await nav("承認待ち").click();
  await expect(unread(QUESTION_A)).toBeVisible();
  await waitingRow(page, QUESTION_A).getByRole("link").click();
  await page.goBack();
  await expect(unread(OPEN)).toBeVisible();
  await waitingRow(page, OPEN).getByRole("link").click();
  await page.goBack();
  await expect(banner(page)).toContainText("つながっていません");
  expect(await sentWith(page, "ntc_")).toEqual([]);

  await context.setOffline(false);
  await expect.poll(() => sentWith(page, "ntc_")).toEqual([NOTICE_QUESTION, NOTICE_OPEN]);
});

test("connection=pending は確定待ちが 1 件ある状態で、取り下げると消える", async ({ page }) => {
  await page.goto(`${DUMMY}/p/${PROJECT_A}/approvals/${OPEN}?connection=pending`);
  await expect(banner(page)).toContainText("確定待ち 1 件");
  await expect(main(page)).toContainText("つながってから確定");
  await button(page, "取り下げる").click();
  await expect(page.getByText("確定待ち 1 件")).toHaveCount(0);
  await expect(button(page, "承認する")).toBeVisible();
});

test("connection=offline で押した確定待ちは、開き直しても残る", async ({ page }) => {
  // 写しを置いてから、つながっていない端末として開き直す
  const detail = `${DUMMY}/p/${PROJECT_A}/sprints/${SPRINT_A}`;
  await page.goto(detail);
  await expect(button(page, "取り消す")).toBeVisible();
  await expect.poll(() => snapshotCount(page, "sprint")).toBe(1);
  await page.goto(`${detail}?connection=offline`);
  await expect(banner(page)).toContainText("つながっていません");
  await button(page, "取り消す").click();
  await page.getByRole("dialog").getByRole("button", { name: "取り消す", exact: true }).click();
  await expect(banner(page)).toContainText("確定待ち 1 件");
  await expect(main(page)).toContainText("つながってから確定");
  await page.reload();
  await expect(banner(page)).toContainText("確定待ち 1 件");
  await expect(main(page)).toContainText("つながってから確定");
});
