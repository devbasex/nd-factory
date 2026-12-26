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
  // 読む資料から、元の資料の根拠の抜粋を開ける（#1506）
  await detail.locator('[data-outline="documents"] li').nth(1).getByRole("link", { name: "抜粋を見る" }).click();
  const evidence = detail.locator('[data-part="ask-evidence"] [data-evidence="1"]');
  await expect(evidence).toBeFocused();
  // Issue の本文は Markdown なので、文書と同じ部品で描く（#1661）
  await expect(evidence.locator('.nd-excerpt[data-format="markdown"]')).toHaveText("請求の一覧を月で絞り込む");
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

test("検証依頼の長い URL は、どの欄でも枠とページの幅からはみ出さずにリンクで出し、押すと行き先を確かめてから別のタブで開く。手順の印は変えない（#2601）", async ({ page, context }) => {
  const base = detailOf("verify");
  const material = base["material"] as { verify: Row };
  const url = (name: string) => `https://files.example.com/${name}/${"very-long-name".repeat(12)}.zip`;
  const text = (name: string) => `（${url(name)}）を保存する。`;
  const verify = { ...material.verify, purpose: text("purpose"), why_you: text("why"), cost: text("cost"), preparation: text("preparation"), steps: [{ open: text("open"), do: text("do"), expect: text("expect") }], rollback: text("rollback") };
  const detail = await open(page, { ...base, material: { ...material, verify } });
  for (const name of ["purpose", "why", "cost", "preparation", "open", "do", "expect", "rollback"]) await expect(detail.getByRole("button", { name: url(name), exact: true })).toBeVisible();
  expect(await spilledText(page, '[data-part="outline"] li, [data-part="verify"] dd, [data-part="detail"] .nd-link-button')).toEqual([]);
  await context.route("https://files.example.com/**", (route) => route.fulfill({ body: "ok" }));
  await detail.getByRole("button", { name: url("open"), exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(url("open"));
  const popup = context.waitForEvent("page");
  await dialog.getByRole("button", { name: "開く", exact: true }).click();
  await expect(await popup).toHaveURL(url("open"));
  await expect(detail.locator('[data-step="1"] input[type="checkbox"]')).not.toBeChecked();
});

test("取り次ぎの資料がある質問は、5 つを先に出し、元の資料は閉じた折り畳みに置いて、開いても決めること・推奨・元の選択肢を繰り返さない", async ({ page }) => {
  const detail = await open(page, RELAYED);
  const relay = RELAYED["relay"] as { decide: string; recommendation: { reason: string }; evidence: { title: string; url: string }[] };
  expect(await sections(detail)).toEqual(["decide", "recommendation", "points", "options", "documents"]);
  await expect(detail.locator('[data-part="outline"]')).toHaveAttribute("lang", "ja");
  // 読む資料はタイトルつきのリンクで、何が書いてあるかを添える
  const documents = detail.locator('[data-outline="documents"] > ol > li');
  await expect(documents).toHaveCount(2);
  await expect(documents.nth(0).locator("a")).toHaveText("Issue #34");
  await expect(documents.nth(0)).toContainText("今週の公開に含める Issue");
  // Issue は題と指した節の抜粋を、ファイルは指した行の抜粋を、開かなくても読める（#1506）
  await expect(documents.nth(0).locator('[data-content="title"]')).toHaveText("請求の一覧を月で絞り込む");
  await expect(documents.nth(0).locator('.nd-excerpt[data-format="markdown"] li').first()).toContainText("請求の一覧を月で絞り込める");
  await expect(documents.nth(1).locator(".nd-excerpt pre")).toContainText('"staging",');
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

/** 取り次ぎの資料を付けた設計の承認 */
const relayedDesign = (over: Row): Row => ({
  ...detailOf("design"),
  relay: { ...(RELAYED["relay"] as Row), options: [{ label: "承認する", description: "実装が始まる", word: "approved" }, { label: "直してから", description: "設計が直される", word: "request_changes" }], recommendation: { option: "承認する", reason: "モックのとおりに作れる。" }, ...over },
});

test("設計の承認の取り次ぎの資料は、読む資料の先頭に、共有文書に出したモックを開くリンクを出す（#1698）", async ({ page }) => {
  const [project, doc] = ["prj_01890a5d-ac96-774b-bcce-0000000000b1", "doc_01890a5d-ac96-774b-bcce-0000000000d1"];
  const mock = { kind: "mock", ref: `${project}/${doc}`, title: "パネルのモック", command: null, note: "分ける・まとめるを試せる", url: null, excerpt: "", clipped: false, redacted: false };
  const detail = await open(page, relayedDesign({ evidence: [mock, ...(RELAYED["relay"] as { evidence: Row[] }).evidence] }));
  const first = detail.locator('[data-outline="documents"] > ol > li').first();
  await expect(first.getByRole("link", { name: "パネルのモック" })).toHaveAttribute("href", `/p/${project}/docs?doc=${doc}`);
  expect(await smallTargets(page)).toEqual([]);
});

test("モックの無い設計の承認の取り次ぎの資料は、読む資料の先頭に、無いことと理由を出す（#1698）", async ({ page }) => {
  const detail = await open(page, relayedDesign({ no_mock: "見た目を変えない設計" }));
  await expect(detail.locator('[data-outline="documents"] > ol > li').first()).toHaveText("モックはありません（見た目を変えない設計）");
});

const REQUIREMENTS = DETAILS.filter((d) => d["gate"] === "requirement");
for (const [name, item] of [["初めて", REQUIREMENTS[0]!], ["取り直し", REQUIREMENTS[1]!]] as const) {
  test(`要求の承認（${name}）は、受け入れ条件と、前に承認した条件との違いを、Issue を開かずに読める（#2559）`, async ({ page }) => {
    const detail = await open(page, item);
    const material = item["material"] as { acceptance_criteria: string[]; approved_criteria?: string[]; decisions: { decide: string; recommendation: string; reason: string }[] };
    for (const text of material.acceptance_criteria) await expect(detail.locator('[data-requirement="criteria"]').getByText(text, { exact: true })).toBeVisible();
    for (const { decide, recommendation, reason } of material.decisions) for (const text of [decide, recommendation, reason]) await expect(detail.locator('[data-requirement="decisions"]').getByText(text, { exact: true })).toBeVisible();
    await expect(detail.locator("[data-change]")).toHaveText(material.approved_criteria === undefined ? [] : [/変更した条件/, /追加した条件/, /削除した条件/]);
    await readable(page, detail, item, "この受け入れ条件で作ってよいか");
    expect(await spilledText(page, "[data-requirement] p, [data-requirement] li")).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

/** 取り次ぎの資料の読む資料だけを替えた依頼 */
const withEvidence = (evidence: readonly Row[]): Row => ({ ...RELAYED, relay: { ...(RELAYED["relay"] as Row), evidence } });
const SHA = "0a1b2c3d".repeat(5);
const evidenceOf = (title: string, path: string, content: Row, rest: Row = {}): Row => ({ kind: "issue", ref: "acme/api#40", title, command: null, note: "変える所", url: `https://github.com/acme/api/${path}`, excerpt: "", clipped: false, redacted: false, content, ...rest });
const CHANGES = { files: [{ path: `src/${"very-long-directory-name/".repeat(6)}env.ts`, additions: 12, deletions: 3 }], total: 4, additions: 20, deletions: 5 };
const NO_REVIEWS = { approved: 0, changes_requested: 0, commented: 0 };

test("Pull Request とコミットの資料は、題・変わるファイルと行数・時点を添えた CI の結果・レビューの有無を、開かなくても出す（#1506）", async ({ page }) => {
  const as_of = "2026-01-02T03:00:00.000Z";
  const item = withEvidence([
    evidenceOf("変更の PR", "issues/40", { kind: "pull", title: "環境を足す", changes: CHANGES, ci: { passed: 8, failed: 1, running: 2, as_of }, reviews: { ...NO_REVIEWS, approved: 1 } }),
    evidenceOf("出したばかりの PR", "issues/41", { kind: "pull", title: "環境を消す", changes: CHANGES, ci: { passed: 0, failed: 0, running: 0, as_of }, reviews: NO_REVIEWS }),
    evidenceOf("試したコミット", `commit/${SHA}`, { kind: "commit", title: "環境を試す", changes: CHANGES }, { kind: "commit", ref: SHA }),
  ]);
  const detail = await open(page, item);
  const documents = detail.locator('[data-outline="documents"] > ol > li');
  await expect(documents.nth(0).locator('[data-content="title"]')).toHaveText("環境を足す");
  await expect(documents.nth(0).locator('[data-content="changes"]')).toContainText("変わるファイル 4 件（+20 −5）");
  await expect(documents.nth(0).locator('[data-content="changes"] li')).toContainText("env.ts +12 −3");
  await expect(documents.nth(0).locator('[data-content="changes"]')).toContainText("ほか 3 件");
  await expect(documents.nth(0).locator('[data-content="ci"]')).toHaveText(/成功 8 件・失敗 1 件・実行中 2 件（2026\/01\/02.+時点）/);
  await expect(documents.nth(0).locator('[data-content="reviews"]')).toContainText("承認 1 件");
  await expect(documents.nth(1).locator('[data-content="ci"]')).toHaveText(/まだ出ていません（2026\/01\/02.+時点）/);
  await expect(documents.nth(1).locator('[data-content="reviews"]')).toContainText("まだありません");
  await expect(documents.nth(2).locator('[data-content="title"]')).toHaveText("環境を試す");
  await expect(documents.nth(2).locator('[data-content="changes"]')).toContainText("変わるファイル 4 件");
  await expect(documents.nth(2).locator('[data-content="ci"]')).toHaveCount(0);
  await readable(page, detail, item, String((item["relay"] as Row)["decide"]));
});

test("長い抜粋は初めの数行だけを出して続きを折り畳み、中身を取れなかった資料は、そのこととリンクを出す（#1506）。リンクの無いもの（Redmine のチケット）は、GitHub へリンクしない（#2358）", async ({ page }) => {
  const lines = Array.from({ length: 24 }, (_, i) => `条件 ${String(i + 1)} 行目`);
  const item = withEvidence([
    evidenceOf("Issue #40", "issues/40", { kind: "issue", title: "環境を足す" }, { excerpt: lines.join("\n"), clipped: true }),
    evidenceOf("Issue #41", "issues/41", { kind: "unavailable" }),
    evidenceOf("チケット #42", "issues/42", { kind: "unavailable" }, { ref: "acme/api#42", url: null }),
  ]);
  const detail = await open(page, item);
  const documents = detail.locator('[data-outline="documents"] > ol > li');
  await expect(documents.nth(0).getByText("条件 6 行目")).toBeVisible();
  await expect(documents.nth(0).getByText("条件 7 行目")).toBeHidden();
  await documents.nth(0).getByText("続きを見る").click();
  await expect(documents.nth(0).getByText("条件 24 行目")).toBeVisible();
  await expect(documents.nth(0)).toContainText("続きはリンクで確認できます");
  await expect(documents.nth(1).locator('[data-content="unavailable"]')).toContainText("中身を取得できませんでした");
  await expect(documents.nth(1).locator("a")).toHaveAttribute("href", "https://github.com/acme/api/issues/41");
  await expect(documents.nth(1).locator(".nd-excerpt")).toHaveCount(0);
  await expect(documents.nth(2).locator('[data-content="unavailable"]')).toHaveText("中身を取得できませんでした");
  await expect(documents.nth(2).locator("a")).toHaveCount(0);
  await readable(page, detail, item, String((item["relay"] as Row)["decide"]));
});

test("Markdown の資料の抜粋は、表・太字・コード・見出しを文書と同じく描き、表は枠からはみ出さず横にスクロールでき、ほかの資料は等幅のまま出す（#1661）", async ({ page }, testInfo) => {
  const wide = `\`${"very-long-directory-name/".repeat(6)}env.ts\``;
  const markdown = ["### 決めたこと", "", "**検証環境**を `staging` に 1 つ足す。", "", "| 項目 | 場所 | 値 |", "| --- | --- | --- |", `| 環境 | ${wide} | 2 |`, "| 期限 | 今週 | 金曜 |"].join("\n");
  const item = withEvidence([
    evidenceOf("設計の文書", "blob/HEAD/docs/design.md", { kind: "file" }, { kind: "file", ref: "acme/api:docs/design.md:10-17", excerpt: markdown }),
    evidenceOf("環境の一覧", "blob/HEAD/src/env.ts", { kind: "file" }, { kind: "file", ref: "acme/api:src/env.ts:10-12", excerpt: "export const ENVIRONMENTS = [\n  **\"staging\"**,\n];" }),
  ]);
  const detail = await open(page, item);
  const documents = detail.locator('[data-outline="documents"] > ol > li');
  const body = documents.nth(0).locator('[data-content="excerpt"]');
  // 先に出す所は表の手前で切り、表は折り畳んだ続きに丸ごと入る
  await expect(body.locator("table")).toBeHidden();
  await body.getByText("続きを見る").click();
  await expect(body.locator('.nd-excerpt[data-format="markdown"]')).toHaveCount(2);
  await expect(body.locator("h4")).toHaveText("決めたこと");
  await expect(body.locator("strong")).toHaveText("検証環境");
  await expect(body.locator("code").first()).toHaveText("staging");
  await expect(body.locator("table th")).toHaveText(["項目", "場所", "値"]);
  await expect(body.locator("table tbody tr")).toHaveCount(2);
  const shown = await body.innerText();
  for (const mark of ["**", "|", "---", "###", "`"]) expect(shown).not.toContain(mark);
  // 表は抜粋の枠の中に収まり、広い表は枠の中で横にスクロールできる
  const scroller = body.locator(".nd-scroll").filter({ has: page.locator("table") });
  const box = (await body.locator("details > .nd-excerpt").boundingBox())!;
  const frame = (await scroller.boundingBox())!;
  expect(frame.x).toBeGreaterThanOrEqual(box.x - 1);
  expect(frame.x + frame.width).toBeLessThanOrEqual(box.x + box.width + 1);
  const { scrollWidth, clientWidth, overflowX } = await scroller.evaluate((e) => ({ scrollWidth: e.scrollWidth, clientWidth: e.clientWidth, overflowX: getComputedStyle(e).overflowX }));
  expect(overflowX).toBe("auto");
  // 狭い幅では、広い表を枠の中で横に送れる
  if (page.viewportSize()!.width < 1000) expect(scrollWidth).toBeGreaterThan(clientWidth);
  if (scrollWidth > clientWidth) {
    await scroller.evaluate((e) => e.scrollBy({ left: 100 }));
    expect(await scroller.evaluate((e) => e.scrollLeft)).toBeGreaterThan(0);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  // Markdown でない資料は、書いたままの文字を等幅で出す
  await expect(documents.nth(1).locator(".nd-code pre")).toContainText('**"staging"**,');
  await scroller.evaluate((e) => e.scrollTo({ left: 0 }));
  await documents.nth(0).screenshot({ path: testInfo.outputPath("markdown-excerpt.png") });
});
