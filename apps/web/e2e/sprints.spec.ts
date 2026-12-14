import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { snapshotKinds } from "./support/device-db.ts";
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

test("スプリントの一覧は、行に題・状態のバッジ・時刻を出し、「始める」の代わりに新しいセッションへ案内し、行を押すと詳細を開く", async ({ page }) => {
  await page.goto(listUrl);
  const row = main(page).locator(`[data-row="${SPRINT_A}"]`);
  await expect(row).toContainText("ログイン画面の課題を進める");
  await expect(row.locator(".nd-badge")).toContainText("動いている");
  await expect(row.locator("time")).toHaveAttribute("datetime", /^2026-/);
  await expect(main(page).getByRole("link", { name: "スプリントを始める" })).toHaveCount(0);
  await expect(main(page).locator("[data-retired]").getByRole("link", { name: "セッションの一覧を開く" })).toHaveAttribute("href", "/");
  expect(await smallTargets(page)).toEqual([]);
  await row.getByRole("link").click();
  await expect(page).toHaveURL(detailUrl);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("スプリントの詳細");
});

test("スプリントの詳細は、見出し・人を待つもの・レーン・新しい順の 50 件の進捗の事象と読み足しを出す", async ({ page }) => {
  await page.goto(detailUrl);
  await expect(main(page).locator("[data-heading] h2")).toHaveText("ログイン画面の課題を進める");
  await expect(main(page).locator("[data-heading]")).toContainText("手元のマシン");
  await expect(main(page).locator('[data-section="waiting"] [data-row]').first()).toBeVisible();
  await expect(main(page).locator("[data-lane]")).toHaveCount(4);
  await expect(main(page).locator("[data-event]")).toHaveCount(50);
  const times = await main(page)
    .locator("[data-event] time")
    .evaluateAll((all) => all.map((e) => Date.parse(e.getAttribute("datetime") ?? "")));
  expect(times).toEqual([...times].sort((a, b) => b - a));
  await expect(button(page, "古い事象を読む")).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);
});

test("「取り消す」は取り消すレーンの数と取り消せないことを確認のダイアログで出してから確定する", async ({ page }) => {
  await page.goto(detailUrl);
  await button(page, "取り消す").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("3 本のレーンを取り消します");
  await expect(dialog).toContainText("元に戻せません");
  await dialog.getByRole("button", { name: "やめる", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(main(page).locator("[data-heading]")).toContainText("動いている");
  await button(page, "取り消す").click();
  await page.getByRole("dialog").getByRole("button", { name: "取り消す", exact: true }).click();
  await expect(main(page)).toContainText("取り消しを受け付けました");
  await expect(main(page).locator("[data-heading] .nd-badge")).toContainText("取り消した");
  await expect(button(page, "取り消す")).toHaveCount(0);
});

test("つながっていないときの取り消しは、確認のダイアログの後に確定待ちになり、取り下げると元に戻る", async ({ page, context }) => {
  await page.goto(detailUrl);
  await expect(main(page).locator("[data-lane]")).toHaveCount(4);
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

// R4 スプリントを始める（#28 の受け入れ条件 10）。課題の候補の見本は packages/contracts/src/operations/sprint-samples.ts の 22 件
const startUrl = `${DUMMY}/p/${PROJECT_A}/start`;
const candidates = (page: Page) => main(page).locator('[data-section="candidates"] input[type="checkbox"]');
const startButton = (page: Page) => main(page).locator("[data-start]").getByRole("button", { name: "始める", exact: true });

test("課題を 1 件も選ばずに「始める」を押すと「課題を 1 つ以上選んでください」を出し、確定しない", async ({ page }) => {
  await page.goto(startUrl);
  await expect(candidates(page).first()).toBeVisible();
  await startButton(page).click();
  await expect(main(page).getByRole("alert")).toContainText("課題を 1 つ以上選んでください");
  await expect(page).toHaveURL(startUrl);
  expect(await smallTargets(page)).toEqual([]);
});

test("21 件選ぶと「1 回に選べるのは 20 件までです」を出して確定せず、20 件に減らすと始めて R5 で「始めました」を出す", async ({ page }) => {
  await page.goto(startUrl);
  await expect(candidates(page)).toHaveCount(22);
  for (let i = 0; i < 21; i++) await candidates(page).nth(i).check();
  await expect(main(page).locator("[data-selected]")).toContainText("21");
  await startButton(page).click();
  await expect(main(page).getByRole("alert")).toContainText("1 回に選べるのは 20 件までです");
  await expect(page).toHaveURL(startUrl);
  await candidates(page).nth(20).uncheck();
  await startButton(page).click();
  await expect(page).toHaveURL(/\/p\/prj_[^/]+\/sprints\/spr_/);
  await expect(main(page).locator("[data-started]")).toHaveText("始めました");
  await expect(main(page).locator("[data-heading] h2")).toHaveText("選んだ課題を進める");
});

test("レーンの計画は選んだ課題のリポジトリごとに出し、実行の場所と使える量を読むだけで出す", async ({ page }) => {
  await page.goto(startUrl);
  await main(page).locator('[data-candidate="acme/web#40"] input').check();
  await main(page).locator('[data-candidate="acme/ui#41"] input').check();
  await expect(main(page).locator('[data-section="lanes"] [data-lane]')).toHaveCount(2);
  await expect(main(page).locator('[data-section="usage"]')).toContainText("手元のマシン");
  await expect(main(page).locator('[data-section="usage"]')).toContainText("$123.45");
  expect(await smallTargets(page)).toEqual([]);
});

test("409 credential_rotation_in_progress を受けると理由の文言を出し、確定しない", async ({ page }) => {
  await page.goto(`${startUrl}?failure=credential_rotation_in_progress`);
  await candidates(page).first().check();
  await startButton(page).click();
  await expect(main(page).getByRole("alert")).toContainText("資格情報を差し替えている途中です");
  await expect(page).toHaveURL(`${startUrl}?failure=credential_rotation_in_progress`);
  await expect(startButton(page)).toBeEnabled();
});

test("使える量の上限で拒まれると、理由と設定の「利用量と上限」へのリンクを出して「始める」を押せなくする", async ({ page }) => {
  await page.goto(`${startUrl}?failure=monthly_cap_reached`);
  await candidates(page).first().check();
  await startButton(page).click();
  const cap = main(page).locator("[data-cap]");
  await expect(cap).toContainText("今月の上限額に達しています");
  await expect(cap.getByRole("link", { name: "使える量と費用を開く" })).toHaveAttribute("href", /^\/t\/team_[^/?]+\?item=usage$/);
  await expect(startButton(page)).toBeDisabled();
});

test("候補が 0 件なら「このプロジェクトに開いている課題がありません」を出す", async ({ page }) => {
  await page.goto(`${startUrl}?scenario=empty`);
  await expect(main(page).locator('[data-state="empty"]')).toContainText("このプロジェクトに開いている課題がありません");
});

test("止まったレーンには「続きから流す」を出さず、新しいセッションで流すよう案内する", async ({ page }) => {
  await page.goto(detailUrl);
  await expect(main(page).locator("[data-resume-in-session]").first()).toHaveText("続きは、新しいセッションで流してください");
  await expect(button(page, "続きから流す")).toHaveCount(0);
});
