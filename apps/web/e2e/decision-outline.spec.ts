import { readFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets, spilledText } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 承認と問い合わせは、どの区分も、決めること・推す回答と理由・要点・選ぶとどうなるか・読む資料の同じ並びで出す（#1488。
// docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」）。設計の承認・リリースの承認・質問・検証依頼の 4 種類を、3 つの幅（phone を含む）で確かめる

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const DETAILS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => sample.item);
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const PROJECTS = listOf([(sampleOf("projects.list") as { normal: { items: unknown[] }[] }).normal[0]!.items[0]]);
const detailOf = (gate: string, relayed = false): Row => DETAILS.find((d) => d["gate"] === gate && (d["relay"] !== null) === relayed)!;
const RELAYED = detailOf("ask", true);

function worldOf(detail: Row): LocalWorld {
  const place = (detail["place"] ?? (RELAYED["place"] as Row)) as { machine_id: string; container_id: string };
  const world = newWorld({ session: sessionRow({ container_id: place.container_id, place: { name: "dev" } }) });
  pushLines(world, [humanLine(1)]);
  const row = { ...(ROWS.find((r) => r["gate"] === detail["gate"]) ?? ROWS[0]!), approval_id: detail["approval_id"], gate: detail["gate"], title: detail["title"], waiting_since: detail["waiting_since"], answerable: true };
  world.replies = { "projects.list": PROJECTS, "approvals.list": listOf([row]), "approvals.get": { ok: true, item: { ...detail, can_answer: true, cannot_answer_reason: null } } };
  return world;
}

async function open(page: Page, detail: Row): Promise<Locator> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, worldOf(detail));
  await signIn(page, `/approvals?item=approval%3A${String(detail["approval_id"])}`);
  const outline = page.locator('main [data-part="outline"]');
  await expect(outline).toBeVisible();
  return page.locator('main [data-part="detail"]');
}

const sections = (detail: Locator) => detail.locator('[data-part="outline"] [data-outline]').evaluateAll((all) => all.map((e) => e.getAttribute("data-outline")));
const count = (text: string, part: string): number => text.split(part).length - 1;

/** どの区分にも当てる、読みやすさの決まり。同じ文を 2 回出さない・値の無い欄とハッシュ値を出さない・記号を出さない・空の枠を出さない・資料はリンクで開く */
async function readable(page: Page, detail: Locator, item: Row, decide: string): Promise<void> {
  const text = await detail.innerText();
  expect(count(text, decide)).toBe(1);
  expect(count(text, String(item["title"]))).toBeLessThanOrEqual(1);
  for (const absent of ["書かれていません", "ハッシュ値", String(item["material_digest"]).slice(0, 8), "`", "**"]) expect(text).not.toContain(absent);
  expect(await detail.locator(".nd-excerpt pre").evaluateAll((all) => all.filter((e) => e.textContent === "").length)).toBe(0);
  for (const link of await detail.locator('[data-outline="documents"] li > a').all()) {
    await expect(link).toHaveAttribute("href", /^https:\/\/github\.com\/[^/]+\/[^/]+\/(issues|pull|blob|commit)\//);
    await expect(link).toHaveAttribute("target", "_blank");
  }
  expect(await smallTargets(page)).toEqual([]);
  expect(await spilledText(page, '[data-part="outline"] p, [data-part="outline"] li')).toEqual([]);
}

test("設計の承認は、決めること・要点・選ぶとどうなるか・読む資料の順に出し、選択肢は回答のボタンと同じ名前にする", async ({ page }) => {
  const item = detailOf("design");
  const detail = await open(page, item);
  expect(await sections(detail)).toEqual(["decide", "points", "options", "documents"]);
  await expect(detail.locator('[data-outline="decide"]')).toContainText("この設計で実装を始めてよいか");
  await expect(detail.locator("[data-outline-option]")).toHaveText([/^承認/, /^却下/]);
  await expect(detail.getByRole("button", { name: "承認", exact: true })).toBeVisible();
  await expect(detail.locator('[data-outline="documents"] a').first()).toHaveAttribute("href", "https://github.com/acme/web/issues/12");
  await readable(page, detail, item, "この設計で実装を始めてよいか");
});

test("リリースの承認は、同じ並びで出し、要点に利用者への影響の数を出す", async ({ page }) => {
  const item = detailOf("release");
  const detail = await open(page, item);
  expect(await sections(detail)).toEqual(["decide", "points", "options"]);
  await expect(detail.locator('[data-outline="points"]')).toContainText("新しい機能が 1 件あります");
  await readable(page, detail, item, "このバージョンをリリースしてよいか");
});

test("取り次ぎの資料の無い質問（期限切れで元のまま出たもの）も、同じ並びで出し、ファイルと Issue の根拠を GitHub のリンクにする", async ({ page }) => {
  const item: Row = { ...detailOf("ask"), title: "検証環境の e2e の場所", triage_reason: "timed_out" };
  const detail = await open(page, item);
  await expect(detail.locator('[data-triage="timed_out"]')).toBeVisible();
  expect(await sections(detail)).toEqual(["decide", "recommendation", "points", "options", "documents"]);
  const ask = (item["material"] as { ask: { question: string; recommendation: { reason: string } } }).ask;
  const hrefs = await detail.locator('[data-outline="documents"] li > a').evaluateAll((all) => all.map((a) => a.getAttribute("href")));
  expect(hrefs).toEqual(["https://github.com/acme/api/blob/HEAD/src/env.ts#L10-L12", "https://github.com/acme/api/issues/34"]);
  // 推す理由は 1 回だけ出る（概要のタブで繰り返さない）
  expect(count(await detail.innerText(), ask.recommendation.reason)).toBe(1);
  await readable(page, detail, item, ask.question);
});

test("検証依頼は、推す回答の節を持たず、同じ並びで 3 つの回答と対象の Issue へのリンクを出し、目的などを手順の前で繰り返さない", async ({ page }) => {
  const item = detailOf("verify");
  const detail = await open(page, item);
  expect(await sections(detail)).toEqual(["decide", "points", "options", "documents"]);
  await expect(detail.locator("[data-outline-option]")).toHaveText([/^期待どおり/, /^期待と違う/, /^できない・後で/]);
  await expect(detail.locator('[data-outline="documents"] a')).toHaveAttribute("href", "https://github.com/acme/api/issues/123");
  const verify = (item["material"] as { verify: { purpose: string } }).verify;
  expect(count(await detail.innerText(), verify.purpose)).toBe(1);
  await readable(page, detail, item, "手順どおりに操作して、期待どおりに動くかを回答してください");
});

test("取り次ぎの資料がある質問は、5 つを先に出し、元の資料は閉じた折り畳みに置いて、開いても決めること・推奨・元の選択肢を繰り返さない", async ({ page }) => {
  const detail = await open(page, RELAYED);
  const relay = RELAYED["relay"] as { decide: string; recommendation: { reason: string }; evidence: { title: string; url: string }[] };
  expect(await sections(detail)).toEqual(["decide", "recommendation", "points", "options", "documents"]);
  await expect(detail.locator('[data-part="outline"]')).toHaveAttribute("lang", "ja");
  // 読む資料はタイトルつきのリンクで、何が書いてあるかを添える
  const documents = detail.locator('[data-outline="documents"] li');
  await expect(documents).toHaveCount(2);
  await expect(documents.nth(0).locator("a")).toHaveText("Issue #34");
  await expect(documents.nth(0)).toContainText("今週の公開に含める Issue");
  await expect(documents.nth(1).locator("a")).toHaveAttribute("href", relay.evidence[1]!.url);
  // 文の中の記号は、記号を除いた文字で出す
  await expect(detail.locator('[data-outline="points"]')).toContainText("src/env.ts の 環境の一覧 に 1 行足せば済む。");
  // 回答の選択肢は 1 組だけで、説明は「選ぶとどうなるか」にだけ出す
  await expect(detail.locator('input[type="radio"]')).toHaveCount(2);
  await expect(detail.locator("[data-relay-answer]")).not.toContainText("#34 の完了が 1 週間遅れる");
  const original = detail.locator('details[data-part="relay-original"]');
  await expect(original).not.toHaveAttribute("open");
  await original.locator("summary").click();
  await expect(original).toContainText("e2e の確かめの場所が決まらず");
  const ask = (RELAYED["material"] as { ask: { question: string; recommendation: { reason: string } } }).ask;
  for (const repeated of [ask.question, ask.recommendation.reason, relay.decide, relay.recommendation.reason]) expect(await original.innerText()).not.toContain(repeated);
  await expect(original.locator('[data-part="ask-compare"]')).toHaveCount(0);
  await readable(page, detail, RELAYED, relay.decide);
});
