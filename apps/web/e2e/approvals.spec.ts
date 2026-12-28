import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { listOf, newWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets, spilledText } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { waitingList } from "./support/panel.ts";

// 設計の承認（#2697）と設計・リリース承認（#3096）は、設計書とモックを開いて答える所までを、3 つの幅で確かめる。
// R16 承認待ち・問い合わせの主な流れを、生成したサンプルのダミーで通して確かめる（#28 の受け入れ条件 7）。並びの細かな場合分け・却下・資料が変わったとき・
// つながらないとき・通知から開いたときは、単体テスト（test/screens.test.tsx・test/decision-screens.test.tsx）が確かめる。
// 見本の ID は packages/contracts/src/operations/decisions.ts の見本と同じ

const DUMMY = "http://localhost:4174";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d002";

const button = (page: Page, name: string) => page.locator("main").getByRole("button", { name, exact: true });

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test("自分の答えを待つものが先に並び、行を押すと同じページで材料が開き、「承認」の 1 手で答え済みになる", async ({ page }) => {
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
  await expect(page.locator('main [data-part="answered-notice"]')).toContainText("回答済み");
  await expect(list.locator(`[data-row="${APPROVAL}"]`)).toHaveCount(0);
});

// 設計の承認を開き、画像まで読めた詳細
async function openDesign(page: Page) {
  await page.goto(`${DUMMY}/approvals?item=approval%3A${APPROVAL}`);
  const designs = page.locator('main [data-part="designs"]');
  await expect(designs.locator('[data-mock="shown"]')).toHaveCount(2);
  return designs;
}

const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test("設計の承認は、モックを重ねて開き、設計書の章を文書ビューアで開いて戻れる。どの幅でもはみ出さない（#2697）", async ({ page }) => {
  const designs = await openDesign(page);
  expect(await fits(page)).toBe(true);
  expect(await spilledText(page, '[data-part="designs"] li')).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);

  await designs.getByRole("button", { name: "ログイン・PC" }).click();
  const image = page.getByRole("dialog", { name: "ログイン・PC" });
  await expect(image.getByRole("img", { name: "ログイン・PC" })).toBeVisible();
  expect(await fits(page)).toBe(true);
  await image.getByRole("button", { name: "閉じる" }).click();
  await expect(image).toHaveCount(0);

  await designs.getByRole("link", { name: "docs/design.md「サインイン」" }).click();
  await expect(page).toHaveURL(/\/docs\?repo=acme%2Fweb&ref=pr%3A34&path=docs%2Fdesign\.md/);
  await expect(page.locator('[data-document="docs/design.md"]')).toBeVisible();
  await page.goBack();
  await expect(page.locator('main [data-part="designs"]')).toBeVisible();
});

for (const answer of ["承認", "変更要求"] as const) {
  test(`設計の承認に「${answer}」で答えられる（#2697）`, async ({ page }) => {
    await openDesign(page);
    await button(page, answer).click();
    if (answer === "変更要求") {
      await page.locator("main").getByRole("textbox", { name: "直す所" }).fill("戻り先を書く");
      expect(await fits(page)).toBe(true);
      await button(page, "変更要求を確定する").click();
    }
    await expect(page.locator('main [data-part="answered-notice"]')).toContainText("回答済み");
  });
}

type Row = Record<string, unknown>;
const sampleOf = <T>(op: string): T => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8")) as T;
const isRelease = ({ item }: { item: Row }) => item["gate"] === "release" && item["relay"] === null;
const DETAILS = sampleOf<{ normal: { item: Row }[]; after: Record<string, { item: Row }[]> }>("approvals.get");
const RELEASE = DETAILS.normal.find(isRelease)!.item;
const RELEASE_ROW = sampleOf<{ normal: { items: Row[] }[] }>("approvals.list").normal[0]!.items.find((row) => row["approval_id"] === RELEASE["approval_id"])!;

// 設計・リリース承認を開き、初めから開いている Issue の画像まで読めた詳細。ダミーは承認の見本を 1 件しか返さないので、通信を差し替えて開く
async function openRelease(page: Page) {
  let answer: string | null = null;
  const world = newWorld({
    replies: {
      "projects.list": listOf(sampleOf<{ normal: { items: Row[] }[] }>("projects.list").normal[0]!.items.filter((row) => row["project_id"] === RELEASE["project_id"])),
      "approvals.list": () => listOf(answer === null ? [RELEASE_ROW] : []),
      "approvals.get": () => ({ ok: true, item: answer === null ? RELEASE : DETAILS.after[`approvals.answer.${answer}`]!.find(isRelease)!.item }),
      "approvals.answer": (item: Row) => {
        answer = String(item["answer"]);
        return { ok: true, item: { approval_id: RELEASE["approval_id"], state: "answered", version: 2 } };
      },
      "documents.image": sampleOf<{ normal: unknown[] }>("documents.image").normal[0],
    },
  });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/approvals?item=approval%3A${String(RELEASE["approval_id"])}`);
  const designs = page.locator('main [data-part="issue-designs"]');
  await expect(designs.locator('[data-mock="shown"]')).toHaveCount(4);
  return { designs, world };
}

const foldsOf = (page: Page) =>
  page.locator("main [data-design]").evaluateAll((all) => all.map((e) => [(e as HTMLElement).dataset["design"], (e as HTMLDetailsElement).open]));

test("設計・リリース承認は、入る Issue ごとに設計書とモックを並べ、見る設計のある Issue だけを開いて始める。どの幅でもはみ出さない（#3096）", async ({ page }) => {
  const { designs } = await openRelease(page);
  await expect(page.locator('main [data-category="release"]')).toHaveText("設計・リリース承認");
  expect(await foldsOf(page)).toEqual([["unseen", true], ["changed", true], ["same", false], ["none", false], ["unavailable", false]]);
  await expect(designs.locator('[data-design="unseen"]').getByRole("link", { name: "docs/invoices.md「月の絞り込み」" })).toBeVisible();
  await expect(designs.locator('[data-design="none"] summary')).toContainText("見るものなし");

  // 承認の後に変わった所は、設計書は差分、モックは承認したときと今の画像
  const changed = designs.locator('[data-design="changed"]');
  await expect(changed.locator('[data-kind="del"]')).toContainText("列は請求番号と金額だけにする");
  await expect(changed.locator('[data-kind="add"]')).toContainText("列は請求番号・月・金額にする");
  await expect(changed.locator('[data-mock="shown"]')).toHaveText(["承認したときの画像", "今の画像"]);
  const tops = await changed.locator('[data-mock="shown"]').evaluateAll((all) => all.map((e) => Math.round(e.getBoundingClientRect().top)));
  expect(tops[0]).toBe(tops[1]);

  for (const state of ["same", "none", "unavailable"]) await designs.locator(`[data-design="${state}"] > summary`).click();
  await expect(designs).toContainText("承認した設計から変わった所はありません");
  expect(await fits(page)).toBe(true);
  expect(await spilledText(page, '[data-part="issue-designs"] details')).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);

  await page.getByRole("button", { name: "入る Issue 5 件のうち 2 件に、確認する設計があります" }).click();
  await expect(designs.getByRole("heading", { name: "Issue ごとの設計書と画面モック" })).toBeInViewport();
});

test("設計・リリース承認の資料から設計書の章か画像を開いて戻ると、読んでいた位置と開け閉めが残る（#3096）", async ({ page }) => {
  const { designs } = await openRelease(page);
  await designs.locator('[data-design="unseen"] > summary').click();
  await designs.locator('[data-design="same"] > summary').click();
  const folds = [["unseen", false], ["changed", true], ["same", true], ["none", false], ["unavailable", false]];
  expect(await foldsOf(page)).toEqual(folds);

  const image = designs.getByRole("button", { name: "今の画像" });
  await image.scrollIntoViewIfNeeded();
  const topOf = (target: typeof image) => target.evaluate((e) => Math.round(e.getBoundingClientRect().top));
  const imageTop = await topOf(image);
  await image.click();
  await page.getByRole("dialog", { name: "今の画像" }).getByRole("button", { name: "閉じる" }).click();
  expect(await topOf(image)).toBe(imageTop);
  expect(await foldsOf(page)).toEqual(folds);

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

for (const answer of ["承認", "却下"] as const) {
  test(`設計・リリース承認に「${answer}」で 1 回で答えられる（#3096）`, async ({ page }) => {
    const { world } = await openRelease(page);
    await button(page, answer).click();
    if (answer === "却下") {
      const reason = page.locator("main").getByRole("textbox", { name: "理由" });
      await expect(reason).toHaveAccessibleDescription(/「#41: 直す所」と書きます。直ってから、もう一度承認を求めます/);
      await reason.fill("#34: 月の並びを新しい順にする");
      expect(await fits(page)).toBe(true);
      await button(page, "却下を確定する").click();
    }
    await expect(page.locator('main [data-part="answered-notice"]')).toContainText("回答済み");
    expect(world.calls.filter((call) => call.name === "approvals.answer").map(({ item }) => [item["answer"], item["reason"]])).toEqual([answer === "承認" ? ["approved", undefined] : ["request_changes", "#34: 月の並びを新しい順にする"]]);
  });
}
