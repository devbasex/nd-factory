import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { listOf, newWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets, spilledText } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { waitingList } from "./support/panel.ts";

// R16 承認待ち・問い合わせの主な流れを、生成したサンプルのダミーで、3 つの幅で通して確かめる（#28 の受け入れ条件 7）。
// 設計・リリース承認（#3096）は、ブラウザーが計算する配置と、戻ったときの読んでいた位置だけを見る。出すもの・開け閉めの初めの形・答えとして送る値は、
// 単体テスト（test/screens.test.tsx・test/decision-screens.test.tsx・test/design-material.test.tsx・test/release-designs.test.tsx）が確かめる。
// 見本の ID は packages/contracts/src/operations/decisions.ts の見本と同じ

const DUMMY = "http://localhost:4174";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d002";

const button = (page: Page, name: string) => page.locator("main").getByRole("button", { name, exact: true });

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test("自分の答えを待つものが先に並び、行を押すと同じページで材料が開き、「承認」の 1 手で答え済みになって、材料が閉じる", async ({ page }) => {
  await page.goto(`${DUMMY}/approvals`);
  const list = waitingList(page);
  await expect(list.locator('[data-section="waiting"] [data-row]').first()).toBeVisible();
  expect(await list.locator("[data-section]").evaluateAll((all) => all.map((e) => e.getAttribute("data-section")))).toEqual(["waiting", "others"]);
  expect(await smallTargets(page)).toEqual([]);

  await list.locator(`[data-row="${APPROVAL}"]`).getByRole("link").click();
  await expect(page).toHaveURL(/\/approvals\?item=approval%3A/);
  await expect(page.locator("main [data-material]")).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);

  await button(page, "承認").click();
  // 確認のダイアログを出さない
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator('[data-part="toasts"]')).toContainText("この端末から回答しました");
  await expect(page.locator('[data-part="detail"]')).toHaveCount(0);
  await expect(list.locator(`[data-row="${APPROVAL}"]`)).toHaveCount(0);
});

const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

type Row = Record<string, unknown>;
const sampleOf = <T>(op: string): T => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8")) as T;
const isRelease = ({ item }: { item: Row }) => item["gate"] === "release" && item["relay"] === null;
const RELEASE = sampleOf<{ normal: { item: Row }[] }>("approvals.get").normal.find(isRelease)!.item;
const RELEASE_ROW = sampleOf<{ normal: { items: Row[] }[] }>("approvals.list").normal[0]!.items.find((row) => row["approval_id"] === RELEASE["approval_id"])!;

// 設計・リリース承認を開き、初めから開いている Issue の画像まで読めた詳細。ダミーは承認の見本を 1 件しか返さないので、通信を差し替えて開く
async function openRelease(page: Page) {
  const world = newWorld({
    replies: {
      "projects.list": listOf(sampleOf<{ normal: { items: Row[] }[] }>("projects.list").normal[0]!.items.filter((row) => row["project_id"] === RELEASE["project_id"])),
      "approvals.list": listOf([RELEASE_ROW]),
      "approvals.get": { ok: true, item: RELEASE },
      "documents.image": sampleOf<{ normal: unknown[] }>("documents.image").normal[0],
    },
  });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/approvals?item=approval%3A${String(RELEASE["approval_id"])}`);
  const designs = page.locator('main [data-part="issue-designs"]');
  await expect(designs.locator('[data-mock="shown"]')).toHaveCount(4);
  return designs;
}

const foldsOf = (page: Page) =>
  page.locator("main [data-design]").evaluateAll((all) => all.map((e) => [(e as HTMLElement).dataset["design"], (e as HTMLDetailsElement).open]));

test("設計・リリース承認の資料は、すべて開いてもはみ出さず、設計書の章か画像を開いて戻ると、読んでいた位置と開け閉めが残る（#3096）", async ({ page }) => {
  test.skip(page.viewportSize()!.width === 768, "配置の形が変わる、いちばん狭い幅と PC の幅だけで見る");
  const designs = await openRelease(page);
  // 承認したときの画像と今の画像は、同じ高さに並ぶ
  const tops = await designs.locator('[data-design="changed"] [data-mock="shown"]').evaluateAll((all) => all.map((e) => Math.round(e.getBoundingClientRect().top)));
  expect(tops).toEqual([tops[0], tops[0]]);
  for (const state of ["same", "none", "unavailable"]) await designs.locator(`[data-design="${state}"] > summary`).click();
  expect(await fits(page)).toBe(true);
  expect(await spilledText(page, '[data-part="issue-designs"] details')).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);
  await page.getByRole("button", { name: "入る Issue 5 件のうち 2 件に、確認する設計があります" }).click();
  await expect(designs.getByRole("heading", { name: "Issue ごとの設計書と画面モック" })).toBeInViewport();

  await designs.locator('[data-design="unseen"] > summary').click();
  const folds = [["unseen", false], ["changed", true], ["same", true], ["none", true], ["unavailable", true]];
  expect(await foldsOf(page)).toEqual(folds);
  const image = designs.getByRole("button", { name: "今の画像" });
  await image.scrollIntoViewIfNeeded();
  const topOf = (target: typeof image) => target.evaluate((e) => Math.round(e.getBoundingClientRect().top));
  const imageTop = await topOf(image);
  await image.click();
  await page.getByRole("dialog", { name: "今の画像" }).getByRole("button", { name: "閉じる" }).click();
  expect(await topOf(image)).toBe(imageTop);

  const link = designs.getByRole("link", { name: "docs/csv.md を開く" });
  // 上の端の近くまで動かし、戻さなければ見えない位置にする
  await link.evaluate((e) => e.scrollIntoView({ block: "center" }));
  const top = await topOf(link);
  await link.click();
  await expect(page).toHaveURL(/\/docs\?repo=acme%2Fapi&ref=pr%3A37&path=docs%2Fcsv\.md/);
  await page.goBack();
  await expect(designs.locator('[data-mock="shown"]')).toHaveCount(2);
  expect(await foldsOf(page)).toEqual(folds);
  await expect.poll(async () => Math.abs((await topOf(link)) - top)).toBeLessThanOrEqual(2);
});
