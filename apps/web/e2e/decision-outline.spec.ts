import { readFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets, spilledText } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 承認と問い合わせは、どの区分も、決めること・推す回答と理由・要点・選ぶとどうなるか・読む資料の同じ並びで出す（#1488。
// docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」）。ここでは、本物のブラウザーでしか測れない、枠に収まることだけを確かめる。並びと中身は
// 単体テスト（test/decision-outline.test.ts・test/decision-screens.test.tsx・test/document-content.test.tsx）が確かめる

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

test("検証依頼の長い URL は、どの欄でも枠とページの幅からはみ出さない（#2601）", async ({ page }) => {
  const base = detailOf("verify");
  const material = base["material"] as { verify: Row };
  const url = (name: string) => `https://files.example.com/${name}/${"very-long-name".repeat(12)}.zip`;
  const text = (name: string) => `（${url(name)}）を保存する。`;
  const verify = { ...material.verify, purpose: text("purpose"), why_you: text("why"), cost: text("cost"), preparation: text("preparation"), steps: [{ open: text("open"), do: text("do"), expect: text("expect") }], rollback: text("rollback") };
  const detail = await open(page, { ...base, material: { ...material, verify } });
  for (const name of ["purpose", "why", "cost", "preparation", "open", "do", "expect", "rollback"]) await expect(detail.getByRole("button", { name: url(name), exact: true })).toBeVisible();
  expect(await spilledText(page, '[data-part="outline"] li, [data-part="verify"] dd, [data-part="detail"] .nd-link-button')).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);
});

test("Markdown の資料の抜粋の広い表は、枠からはみ出さず、枠の中で横にスクロールできる（#1661）", async ({ page }) => {
  const wide = `\`${"very-long-directory-name/".repeat(6)}env.ts\``;
  const markdown = ["### 決めたこと", "", "**検証環境**を `staging` に 1 つ足す。", "", "| 項目 | 場所 | 値 |", "| --- | --- | --- |", `| 環境 | ${wide} | 2 |`, "| 期限 | 今週 | 金曜 |"].join("\n");
  const evidence = [
    { kind: "file", ref: "acme/api:docs/design.md:10-17", title: "設計の文書", command: null, note: "変える所", url: "https://github.com/acme/api/blob/HEAD/docs/design.md", excerpt: markdown, clipped: false, redacted: false, content: { kind: "file" } },
  ];
  const detail = await open(page, { ...RELAYED, relay: { ...(RELAYED["relay"] as Row), evidence } });
  const documents = detail.locator('[data-outline="documents"] > ol > li');
  const body = documents.nth(0).locator('[data-content="excerpt"]');
  // 先に出す所は表の手前で切り、表は折り畳んだ続きに丸ごと入る
  await expect(body.locator("table")).toBeHidden();
  await body.getByText("続きを見る").click();
  // 表は抜粋の枠の中に収まり、広い表は枠の中で横にスクロールできる
  const scroller = body.locator(".nd-scroll").filter({ has: page.locator("table") });
  const box = (await body.locator("details > .nd-excerpt").boundingBox())!;
  const frame = (await scroller.boundingBox())!;
  expect(frame.x).toBeGreaterThanOrEqual(box.x - 1);
  expect(frame.x + frame.width).toBeLessThanOrEqual(box.x + box.width + 1);
  const { scrollWidth, clientWidth, overflowX } = await scroller.evaluate((e) => ({ scrollWidth: e.scrollWidth, clientWidth: e.clientWidth, overflowX: getComputedStyle(e).overflowX }));
  expect(overflowX).toBe("auto");
  if (scrollWidth > clientWidth) {
    await scroller.evaluate((e) => e.scrollBy({ left: 100 }));
    expect(await scroller.evaluate((e) => e.scrollLeft)).toBeGreaterThan(0);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});
