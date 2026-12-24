import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { LONG_EVIDENCE } from "./support/long-evidence.ts";
import { smallTargets, spilledText } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { materialPanel, materialUrl, paneled } from "./support/panel.ts";

// `ndf ask` の質問の判断資料のパネル（#629）。会話に質問の行を出さないこと（#1714）・根拠のリンクが資料の該当する行を開くこと・回答

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const ASK = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => sample.item).find((item) => item["gate"] === "ask")!;
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const PROJECTS = (sampleOf("projects.list") as { normal: unknown[] }).normal[0];
const { machine_id: MACHINE, container_id: CONTAINER } = ASK["place"] as { machine_id: string; container_id: string };
const SESSION = `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1`;
const ID = String(ASK["approval_id"]);

function worldOf(): LocalWorld {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "dev" } }) });
  pushLines(world, [humanLine(1)]);
  world.replies = {
    "projects.list": PROJECTS,
    "approvals.list": listOf(ROWS.filter((row) => row["approval_id"] === ID)),
    "approvals.get": { ok: true, item: ASK },
    "approvals.answer": { ok: true, item: { approval_id: ID } },
  };
  return world;
}

async function open(page: Page, world: LocalWorld, path = SESSION): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
}

const card = (page: Page) => page.locator(`[data-approval="${ID}"]`);
const PANEL = `${SESSION}?panel=question&id=${ID}`;
const panel = (page: Page) => materialPanel(page, "判断資料");

test("会話には質問の行を出さず、帯の回答待ちから一覧へ進む。判断資料で、何を決めるか・なぜ聞くか・選択肢ごとに変わること・推奨と理由が読める（#1714）", async ({ page }) => {
  await open(page, worldOf());
  const band = page.locator('.nd-queue-band [data-group="answer"]');
  await expect(band).toHaveText("回答待ち 1");
  await expect(band).toHaveAttribute("href", `/approvals?item=approval%3A${ID}`);
  await expect(card(page)).toHaveCount(0);
  await page.goto(PANEL);
  await expect(panel(page)).toContainText("e2e の確かめの場所が決まらず");
  // 決めること・推す回答と理由・要点・選ぶとどうなるか・読む資料の 5 つの並びで出す（#1488）
  await expect(panel(page).locator('[data-outline-option="足す"]')).toContainText("月の費用が増える");
  await expect(panel(page).locator('[data-outline-option="足さない"]')).toContainText("推奨");
  await expect(panel(page).locator('[data-outline="recommendation"]')).toContainText("待ちは 1 日で済み");
  expect(await smallTargets(page)).toEqual([]);
  const tags = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
  expect((await new AxeBuilder({ page }).include(paneled(page.viewportSize()!) ? 'main [data-part="detail"]' : "[data-panel]").withTags(tags).analyze()).violations.map((v) => v.id)).toEqual([]);
});

test("文中の根拠のリンクを押すと、判断資料の根拠の該当する行が開く", async ({ page }) => {
  await open(page, worldOf(), PANEL);
  await panel(page).locator("[data-evidence-link]").first().click();
  await expect(page).toHaveURL(materialUrl(page, SESSION, "question", ID, "&tab=evidence&ev=0"));
  const opened = panel(page).locator('[data-evidence="0"]');
  await expect(opened).toHaveAttribute("aria-current", "true");
  await expect(opened).toBeFocused();
  await expect(opened).toContainText("src/env.ts:10-12");
  await expect(opened).toContainText("ENVIRONMENTS");
  await expect(panel(page).locator('[data-evidence="1"]').getByRole("link", { name: "GitHub で開く" })).toHaveAttribute("href", "https://github.com/acme/api/issues/34");

  // 判断資料の概要には、5 つの並びに無い欄だけを出す
  await panel(page).getByRole("button", { name: "概要" }).click();
  await expect(panel(page).locator('[data-tab="overview"]')).toContainText("推奨が変わる場合");
  await expect(panel(page).locator('[data-tab="overview"]')).toContainText("後から足せる");
  await panel(page).getByRole("button", { name: "選択肢の比較" }).click();
  await expect(panel(page).locator('[data-part="ask-compare"]')).toContainText("費用");
  await expect(panel(page).locator('[data-sample="足す"]')).toContainText("e2e");
  // 5 つの並びの要点の文中のリンクも、同じ根拠を開く
  await panel(page).locator('[data-outline="points"] [data-evidence-link="0"]').first().click();
  await expect(panel(page).locator('[data-evidence="0"]')).toHaveAttribute("aria-current", "true");
});

test("サブリポジトリで出した質問は、文中の `#番号` が、主リポジトリでなくそのサブリポジトリの Issue を指す（#1327）", async ({ page }) => {
  // nd ランタイムは、サブリポジトリ（acme/plugins）で出した質問をそのリポジトリで登録する。会話は主リポジトリ（acme/api）のセッション
  const ask = { ...(ASK["material"] as { ask: Row }).ask, blocked: "#6479 の作り方が決まらない" };
  const world = worldOf();
  world.replies["approvals.get"] = { ok: true, item: { ...ASK, place: { ...(ASK["place"] as Row), repository: "acme/plugins" }, material: { ...(ASK["material"] as Row), ask } } };
  await open(page, world, `${SESSION}?panel=question&id=${ID}`);
  await expect(panel(page).getByRole("link", { name: "#6479", exact: true })).toHaveAttribute("href", "https://github.com/acme/plugins/issues/6479");
});

test("選択肢と文で回答する。何も選ばずには送らない", async ({ page }) => {
  const world = worldOf();
  await open(page, world, `${SESSION}?panel=question&id=${ID}`);
  const answer = panel(page).getByRole("button", { name: "回答する", exact: true });
  await answer.click();
  await expect(panel(page)).toContainText("選択肢を選ぶか、回答の文を入力してください");
  expect(world.calls.filter((c) => c.name === "approvals.answer")).toEqual([]);
  await panel(page).getByRole("radio", { name: /足さない/ }).check();
  await panel(page).getByLabel("回答の文（任意）").fill("来週に見直す");
  await answer.click();
  await expect.poll(() => world.calls.filter((c) => c.name === "approvals.answer").map((c) => c.item)).toEqual([expect.objectContaining({ answer: "reply", option: "足さない", reason: "来週に見直す" })]);
});

test("長い 1 行の根拠と見本を開いても、ページが横に広がらず、抜粋と見本の文が枠の内側に収まる（#1449）", async ({ page }) => {
  const original = (ASK["material"] as { ask: Row }).ask;
  const options = (original["options"] as Row[]).map((option, index) => (index === 0 ? { ...option, sample: LONG_EVIDENCE.map((e) => e.excerpt).join("\n") } : option));
  const ask = { ...original, evidence: LONG_EVIDENCE, options };
  const world = worldOf();
  world.replies["approvals.get"] = { ok: true, item: { ...ASK, material: { ...(ASK["material"] as Row), ask } } };
  await open(page, world, `${SESSION}?panel=question&id=${ID}&tab=evidence`);
  const evidence = panel(page).locator('[data-part="ask-evidence"]');
  await expect(evidence.locator("[data-evidence]")).toHaveCount(LONG_EVIDENCE.length);
  await expect(evidence.locator('[data-evidence="2"]')).toContainText("a1b2c3d4");
  expect(await spilledText(page, '[data-part="ask-evidence"] pre, [data-part="ask-evidence"] li > p')).toEqual([]);

  await panel(page).getByRole("button", { name: "選択肢の比較" }).click();
  await expect(panel(page).locator("[data-sample] pre")).toContainText("a1b2c3d4");
  expect(await spilledText(page, "[data-sample] pre")).toEqual([]);
});
