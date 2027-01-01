import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { listOf, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { LONG_EVIDENCE } from "./support/long-evidence.ts";
import { smallTargets, spilledText } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { waitingRows } from "./support/panel.ts";

// 承認と問い合わせは、どの区分も、決めること・推す回答と理由・要点・選ぶとどうなるか・読む資料の同じ並びで出す（#1488。
// docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」）。前提・課題・決めたいことを持つ依頼は、並びが変わる（#3879）。ここでは、本物のブラウザーでしか測れない、枠に収まることだけを確かめる。並びと中身は
// 単体テスト（test/decision-outline.test.ts・test/decision-screens.test.tsx・test/document-content.test.tsx）が確かめる

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const DETAILS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => sample.item);
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const detailOf = (gate: string, relayed = false): Row => DETAILS.find((d) => d["gate"] === gate && (d["relay"] !== null) === relayed)!;
const RELAYED = detailOf("ask", true);
// 依頼のプロジェクトを、見られるプロジェクトの一覧に必ず入れる。入っていないと、一覧を読み終える前に送った依頼の読み出しが退けられて「見つからない」になり、送る順で結果が揺れる
const PROJECTS = listOf((sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!.items.filter((project) => project["project_id"] === RELAYED["project_id"]));

const url = (name: string) => `https://files.example.com/${name}/${"very-long-name".repeat(12)}.zip`;
const linked = (name: string) => `（${url(name)}）を保存する。`;
const wide = `\`${"very-long-directory-name/".repeat(6)}env.ts\``;
const table = ["### 決めたこと", "", "**検証環境**を `staging` に 1 つ足す。", "", "| 項目 | 場所 | 値 |", "| --- | --- | --- |", `| 環境 | ${wide} | 2 |`, "| 期限 | 今週 | 金曜 |"].join("\n");

/** 枠に収まるかを見る依頼。n と題で見分ける */
const longOf = (n: number, title: string, base: Row, over: Row): Row => ({ ...base, ...over, approval_id: `apr_01935b4e-7c2a-7d10-8f3e-00000000f10${n}`, title, project_id: RELAYED["project_id"], place: RELAYED["place"], can_answer: true, cannot_answer_reason: null });
const materialOf = (row: Row, part: "verify" | "ask") => (row["material"] as Record<typeof part, Row>)[part];
const withPart = (row: Row, part: "verify" | "ask", over: Row): Row => ({ material: { ...(row["material"] as Row), [part]: { ...materialOf(row, part), ...over } } });
const withRelay = (evidence: unknown): Row => ({ relay: { ...(RELAYED["relay"] as Row), evidence } });
const [verify, asked] = [detailOf("verify"), detailOf("ask")];

const URLS = longOf(1, "長い URL", verify, withPart(verify, "verify", {
  purpose: linked("purpose"), why_you: linked("why"), cost: linked("cost"), preparation: linked("preparation"), steps: [{ open: linked("open"), do: linked("do"), expect: linked("expect") }], rollback: linked("rollback"),
}));
const TABLE = longOf(2, "広い表", RELAYED, withRelay([
  { kind: "file", ref: "acme/api:docs/design.md:10-17", title: "設計の文書", command: null, note: "変える所", url: "https://github.com/acme/api/blob/HEAD/docs/design.md", excerpt: table, clipped: false, redacted: false, content: { kind: "file" } },
]));
const RELAY = longOf(3, "取り次ぎの長い根拠", RELAYED, withRelay(LONG_EVIDENCE));
const ASK = longOf(4, "質問の長い根拠", asked, withPart(asked, "ask", {
  evidence: LONG_EVIDENCE,
  options: (materialOf(asked, "ask")["options"] as Row[]).map((option, index) => (index === 0 ? { ...option, sample: LONG_EVIDENCE.map((e) => e.excerpt).join("\n") } : option)),
}));
const HEADED = longOf(5, "取引先ごとの締め日と支払いの条件を、請求書の作成と催促のメールの両方で同じ設定から読むように変えてよいか", asked, {
  material: {
    ...(asked["material"] as Row),
    ask: {
      ...materialOf(asked, "ask"),
      options: ["A 案", "B 案", "C 案", "D 案"].map((label) => ({ ...(materialOf(asked, "ask")["options"] as Row[])[0]!, label })),
      recommendation: { option: "A 案", reason: "直す所が 1 つになる" },
    },
    brief: {
      asks_for: "approval", target: { title: "Pull Request #1042 取引先ごとの締め日と支払いの条件を 1 つの設定にまとめる変更", version: "9d03b7e", url: "https://github.com/acme/api/pull/1042" }, short_id: "0123abcd",
      premise: "取引先ごとに、請求の締め日と支払いの条件が決まっている。", problem: "片方だけを直した取引先が 4 社あった。", to_decide: "2 つの設定を 1 つにまとめてよいか",
    },
  },
});
const LONG = [URLS, TABLE, RELAY, ASK, HEADED];

const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test("検証依頼の長い URL・広い表・長い 1 行の根拠と見本は、どれも枠とページの幅からはみ出さない（#1449・#1661・#2601）", async ({ page }) => {
  const { machine_id: MACHINE, container_id } = RELAYED["place"] as { machine_id: string; container_id: string };
  const world = newWorld({ session: sessionRow({ machine_id: MACHINE, container_id, place: { name: "dev" } }) });
  const rows = LONG.map(({ approval_id, gate, title }) => ({ ...ROWS.find((row) => row["gate"] === gate)!, project_id: RELAYED["project_id"], place: RELAYED["place"], approval_id, title, answerable: true }));
  world.replies = { "projects.list": PROJECTS, "approvals.list": listOf(rows), "approvals.get": ({ approval_id }: Row) => ({ ok: true, item: LONG.find((detail) => detail["approval_id"] === approval_id) }) };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/approvals");
  // ページを読み直さず、一覧の行で資料を替える
  const detail = page.locator('main [data-part="detail"]');
  const show = async ({ title }: Row) => {
    await waitingRows(page).filter({ hasText: String(title) }).getByRole("link").click();
    await expect(detail.locator('[data-part="detail-head"]')).toContainText(String(title));
    await expect(detail.locator('[data-part="outline"]')).toBeVisible();
  };

  await test.step("検証依頼の長い URL", async () => {
    await show(URLS);
    for (const name of ["purpose", "rollback"]) await expect(detail.getByRole("button", { name: url(name), exact: true })).toBeVisible();
    expect(await spilledText(page, '[data-part="outline"] li, [data-part="verify"] dd, [data-part="detail"] .nd-link-button')).toEqual([]);
    expect(await smallTargets(page)).toEqual([]);
  });

  await test.step("抜粋の広い表は、枠の中で横にスクロールできる", async () => {
    await show(TABLE);
    const body = detail.locator('[data-outline="documents"] > ol > li').first().locator('[data-content="excerpt"]');
    // 先に出す所は表の手前で切り、表は折り畳んだ続きに丸ごと入る
    await expect(body.locator("table")).toBeHidden();
    await body.getByText("続きを見る").click();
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
    expect(await fits(page)).toBe(true);
  });

  await test.step("取り次ぎの資料の、長い 1 行の根拠", async () => {
    await show(RELAY);
    await expect(detail.locator("[data-document]")).toHaveCount(LONG_EVIDENCE.length);
    expect(await spilledText(page, '[data-part="outline"] li')).toEqual([]);
    expect(await fits(page)).toBe(true);
  });

  await test.step("質問の、長い 1 行の根拠と見本", async () => {
    await show(ASK);
    await detail.getByRole("button", { name: /^根拠/ }).click();
    await expect(detail.locator('[data-part="ask-evidence"] [data-evidence="2"]')).toContainText("a1b2c3d4");
    expect(await spilledText(page, '[data-part="ask-evidence"] pre, [data-part="ask-evidence"] li > p')).toEqual([]);
    await detail.getByRole("button", { name: "選択肢の比較" }).click();
    await expect(detail.locator("[data-sample] pre")).toContainText("a1b2c3d4");
    expect(await spilledText(page, "[data-sample] pre")).toEqual([]);
  });

  await test.step("スマートフォンの幅で、題と対象が長く、選択肢が 4 つでも、頼んでいることと対象がスクロールせずに読める（#3879）", async () => {
    // 頼んでいることと対象の、上下の端の点に、ほかのもの（回答の欄・下端の帯）が重なっていないか
    const isReadable = () =>
      page.locator('[data-part="head-facts"] dl > div').evaluateAll((rows) =>
        rows.slice(0, 2).map((row) => {
          const { x, y, width, height } = row.getBoundingClientRect();
          return [y + 1, y + height - 1].every((at) => row.contains(document.elementFromPoint(x + width / 2, at)));
        }),
      );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/approvals");
    await show(HEADED);
    await expect.poll(isReadable).toEqual([true, true]);
    expect(await fits(page)).toBe(true);
    // 会話の横のパネルは、回答の欄が下端に留まる
    await page.goto(`/m/${MACHINE}/c/${container_id}/sessions/organizer-1?panel=question&id=${String(HEADED["approval_id"])}`);
    await expect(page.locator(".nd-approval-foot").getByRole("radio").first()).toBeInViewport();
    await expect.poll(isReadable).toEqual([true, true]);
    expect(await smallTargets(page)).toEqual([]);
  });
});
