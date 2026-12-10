import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { smallTargets } from "./support/measure.ts";

// R2 オーガナイザーの一覧と R15 会話を、生成したサンプルのダミーで通して確かめる（#28 の受け入れ条件 3〜6）。
// 見本の ID と題は packages/contracts/src/operations/organizers.ts の見本と同じ

const DUMMY = "http://localhost:4174";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const ORG_ACTIVE = "org_01935b4e-7c2a-7d10-8f3e-00000000c001";
const CHAT = `${DUMMY}/p/${PROJECT_A}/organizers/${ORG_ACTIVE}`;

// R2 の一覧を通す 4 件（一覧の並び・0 件・右の段の会話・右の段の「再開する」）は fixme にしている。
// #4 から R2 は区画の印でオーガナイザーを読まない（決定 10）。区画を読むに替える #10・#399 で fixme を外す。
// ダミーの organizers.get は見本の先頭（動いているもの）だけを返すので、「再開する」は R15 でも止まった状態を作れない

const flow = (page: Page) => page.locator("main .nd-chat-flow").first();
const humanItems = (page: Page) => flow(page).locator('> li[data-kind="human"]');

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test.fixme("止まったオーガナイザーが動いているものより上に出て、終わったものは 7 日以内のものだけを畳んで出す", async ({ page }) => {
  await page.goto(`${DUMMY}/`);
  const list = page.locator("main .nd-organizers-list");
  await expect(list.locator("[data-section]").first()).toBeVisible();
  expect(await list.locator("[data-section]").evaluateAll((all) => all.map((e) => e.getAttribute("data-section")))).toEqual([
    "stopped",
    "running",
    "ended",
  ]);
  const states = await list.locator("[data-organizer]").evaluateAll((all) => all.map((e) => e.getAttribute("data-organizer-state")));
  expect(states[0]).toBe("stopped");
  expect(states.slice(1)).not.toContain("stopped");
  // 休止中は状態のバッジで出す
  await expect(list.locator('[data-organizer-state="paused"]')).toContainText("休止中");
  // 終わったものは畳み、開くと 7 日以内に終わったものだけを出す
  await expect(list.locator('[data-organizer-state="ended"]')).toHaveCount(0);
  await list.getByRole("button", { name: /終わったもの/ }).click();
  await expect(list.locator('[data-organizer-state="ended"]')).toHaveCount(1);
  await expect(page.getByText("古いレーンを片づける")).toHaveCount(0);
  expect(await smallTargets(page)).toEqual([]);
});

test.fixme("オーガナイザーが 0 件のとき、空の状態と「オーガナイザーを立てる」を出す", async ({ page }) => {
  await page.goto(`${DUMMY}/?scenario=empty`);
  const empty = page.locator('main [data-state="empty"]');
  await expect(empty).toContainText("オーガナイザーがありません");
  await expect(empty.getByRole("button", { name: "オーガナイザーを立てる" })).toBeVisible();
});

test.fixme("PC とタブレットの幅では一覧の右の段に会話を出し、スマートフォンの幅では一覧だけを出す", async ({ page }, info) => {
  await page.goto(`${DUMMY}/`);
  await expect(page.locator("main .nd-organizers-list [data-organizer]").first()).toBeVisible();
  const chat = page.locator("main .nd-organizers-chat");
  if (info.project.name === "phone") {
    await expect(chat).toBeHidden();
    return;
  }
  await expect(chat).toBeVisible();
  // 立てた人には右の段にも入力欄を出す
  await expect(chat.getByRole("button", { name: "送る" })).toBeVisible();
});

test("会話の入力欄は立てた人に出て、送ると 1 手でキャッシュ中の項目が末尾に出て、取り下げると消える", async ({ page }) => {
  await page.goto(CHAT);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("オーガナイザーの会話");
  await expect(humanItems(page).first()).toBeVisible();
  const before = await humanItems(page).count();
  await page.getByLabel("本文").fill("作り物の指示を送る");
  await page.getByRole("button", { name: "送る" }).click();
  await expect(humanItems(page)).toHaveCount(before + 1);
  const last = humanItems(page).last();
  await expect(last).toContainText("キャッシュ中");
  await expect(page.locator("main .nd-chat-flow > li").last()).toHaveAttribute("data-kind", "human");
  await last.getByRole("button", { name: "取り下げる" }).click();
  await expect(humanItems(page)).toHaveCount(before);
  expect(await smallTargets(page)).toEqual([]);
});

test("会話の項目は種類ごとに出し分け、答えの Markdown は生の HTML・画像・許さない行き先のリンクを要素にしない", async ({ page }) => {
  await page.goto(CHAT);
  await expect(flow(page).locator("> li").first()).toBeVisible();
  const kinds = await flow(page)
    .locator("> li")
    .evaluateAll((all) => all.map((e) => e.getAttribute("data-kind")));
  expect(new Set(kinds)).toEqual(new Set(["human", "answer", "line", "boxed", "state"]));
  const answer = flow(page).locator('> li[data-kind="answer"]');
  await expect(answer.locator("script, img")).toHaveCount(0);
  const hrefs = await answer.locator("a").evaluateAll((all) => all.map((a) => a.getAttribute("href") ?? ""));
  expect(hrefs).toHaveLength(2);
  expect(hrefs[0]).toMatch(/^\/p\/prj_[^/]+\/sprints\/spr_/);
  expect(hrefs[1]).toBe("https://github.com/acme/web/issues/12");
  await expect(answer).toContainText("外のページ");
  await expect(answer).toContainText("スクリプト");
  // 承認待ちは枠つきで、承認の画面へのリンクと、承認は承認の画面のボタンで行う旨を出す
  const boxed = flow(page).locator('> li[data-kind="boxed"]').first();
  await expect(boxed).toContainText("承認は承認の画面のボタンで行います");
  await expect(boxed.getByRole("link", { name: "承認の画面を開く" })).toHaveAttribute("href", /\/approvals\/apr_/);
});

test("会話を開くと最新の項目と入力欄が画面の中に出る", async ({ page }) => {
  await page.goto(CHAT);
  await expect(flow(page).locator("> li").last()).toBeInViewport();
  await expect(page.getByRole("button", { name: "送る" })).toBeInViewport();
});

// 会話の見出しの実行の場所と、終える・再開する（#28 の Task 23。screens.md の「オーガナイザー（一覧と会話）」）

test.fixme("立てた人に「再開する」が出て、押すと状態のバッジが変わる", async ({ page }, info) => {
  // スマートフォンの幅の R2 は一覧だけを出すので、右の段の会話は PC とタブレットの幅で確かめる
  test.skip(info.project.name === "phone", "右の段の会話は PC とタブレットの幅だけ");
  await page.goto(`${DUMMY}/`);
  const chat = page.locator("main .nd-organizers-chat");
  const head = chat.locator("[data-organizer-head]");
  // 止まったものが先頭なので、右の段には止まったオーガナイザー（使える量の上限）を出す
  await expect(head).toContainText("止まった");
  await expect(head).toContainText("使える量の上限で止まりました");
  await expect(head).toContainText("実行の場所");
  const id = await chat.getAttribute("data-chat");
  await head.getByRole("button", { name: "再開する" }).click();
  await expect(head).toContainText("入力待ち");
  await expect(head.getByRole("button", { name: "再開する" })).toHaveCount(0);
  await expect(page.locator(`main .nd-organizers-list [data-organizer="${id}"]`)).toHaveAttribute("data-organizer-state", "active");
  expect(await smallTargets(page)).toEqual([]);
});

test("会話の見出しに実行の場所を出し、「終える」は確認のダイアログを通してから終える", async ({ page }) => {
  await page.goto(CHAT);
  const head = page.locator("main [data-organizer-head]");
  await expect(head).toContainText("実行の場所: サービスの実行環境");
  await head.getByRole("button", { name: "終える" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("始めたスプリントは止まりません");
  await expect(dialog).toContainText("元に戻せません");
  await dialog.getByLabel("終える理由（任意）").fill("作り物の終える理由");
  await dialog.getByRole("button", { name: "終える" }).click();
  await expect(head).toContainText("終わった");
  await expect(head.getByRole("button", { name: "終える" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "送る" })).toHaveCount(0);
});
