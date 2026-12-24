import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { LONG_EVIDENCE } from "./support/long-evidence.ts";
import { smallTargets, spilledText } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { waitingList } from "./support/panel.ts";

// オーガナイザーが先に捌く（#1385。docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」）。
// ワーカーとレフェリーの依頼は、オーガナイザーが人へ出すまで「承認待ち・問い合わせ」に出ず、人へ出したものは取り次ぎの資料（選択肢と記述欄・材料・利用者の言語の文）で出る

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const DETAILS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => sample.item);
const RELAYED = DETAILS.find((item) => item["relay"] !== null)!;
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const HELD = ROWS.find((row) => row["answerable"] === false)!;
// 一覧はプロジェクトごとに読むので、同じ行が重ならないよう 1 つのプロジェクトにする
const PROJECTS = listOf([(sampleOf("projects.list") as { normal: { items: unknown[] }[] }).normal[0]!.items[0]]);
const { machine_id: MACHINE, container_id: CONTAINER } = RELAYED["place"] as { machine_id: string; container_id: string };
const ID = String(RELAYED["approval_id"]);
// 一覧の行は、取り次いだ依頼の詳細と同じ置き場と題にする
const RELAYED_ROW: Row = { ...(ROWS.find((row) => row["gate"] === "ask") as Row), approval_id: ID, title: RELAYED["title"], waiting_since: RELAYED["waiting_since"], answerable: true };

function worldOf(): LocalWorld {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "dev" } }) });
  pushLines(world, [humanLine(1)]);
  world.replies = {
    "projects.list": PROJECTS,
    "approvals.list": listOf([RELAYED_ROW, { ...HELD, place: { ...(HELD["place"] as Row), machine_id: MACHINE, container_id: CONTAINER } }]),
    "approvals.get": { ok: true, item: RELAYED },
    "approvals.answer": { ok: true, item: { approval_id: ID } },
  };
  return world;
}

async function open(page: Page, world: LocalWorld, path: string): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
}

const main = (page: Page) => page.locator("main");

test("オーガナイザーが先に捌いている依頼は、同じコンテナの依頼でも「承認待ち・問い合わせ」に並ばない", async ({ page }) => {
  await open(page, worldOf(), "/approvals");
  await expect(waitingList(page).locator(`[data-row="${ID}"]`)).toBeVisible();
  await expect(waitingList(page).locator(`[data-row="${String(HELD["approval_id"])}"]`)).toHaveCount(0);
  await expect(waitingList(page)).not.toContainText(String(HELD["title"]));
});

test("人へ出した依頼は、取り次ぎの文・推奨・読む資料を元の資料より先に出し、元の資料は折り畳む", async ({ page }) => {
  await open(page, worldOf(), `/approvals?item=approval%3A${ID}`);
  const relay = main(page).locator('[data-part="outline"][data-relay]');
  await expect(relay).toContainText("e2e を流す検証環境を、今月だけ足してよいか");
  await expect(relay).toContainText("共有の検証環境は来週まで埋まっていて");
  await expect(relay).toHaveAttribute("lang", "ja");
  await expect(relay.locator('[data-outline="recommendation"]')).toContainText("#34 は今週の公開に要る");
  await expect(relay.locator('[data-outline="documents"] a').first()).toHaveAttribute("href", "https://github.com/acme/api/issues/34");
  const original = main(page).locator('details[data-part="relay-original"]');
  await expect(original).not.toHaveAttribute("open");
  await original.locator("summary").click();
  await expect(original).toContainText("e2e の確かめの場所が決まらず");
  expect(await smallTargets(page)).toEqual([]);
});

test("人へ出した依頼は、取り次ぎの選択肢と記述欄で答え、選ばずには送らない。質問への回答は、当たる元の選択肢の名前と人の記述を分けて渡す（#1489）", async ({ page }) => {
  const world = worldOf();
  await open(page, world, `/approvals?item=approval%3A${ID}`);
  const answers = main(page).locator("[data-relay-answer]");
  await expect(answers.locator("[data-relay-option]")).toHaveCount(2);
  await expect(answers.locator('[data-relay-option="今月だけ足す"]')).toContainText("推奨");
  // 選ぶとどうなるかは 5 つの並びに出し、回答の欄には選択肢の名前だけを出す（#1488）
  await expect(main(page).locator('[data-outline-option="来週まで待つ"]')).toContainText("#34 の完了が 1 週間遅れる");
  await expect(answers.locator('[data-relay-option="来週まで待つ"]')).not.toContainText("#34 の完了が 1 週間遅れる");
  const send = answers.getByRole("button", { name: "回答する", exact: true });
  await send.click();
  await expect(answers).toContainText("選択肢を選んでください");
  expect(world.calls.filter((c) => c.name === "approvals.answer")).toEqual([]);
  await answers.getByRole("radio", { name: /来週まで待つ/ }).check();
  await answers.getByLabel("記述（任意）").fill("来月に見直す");
  await send.click();
  await expect.poll(() => world.calls.filter((c) => c.name === "approvals.answer").map((c) => c.item)).toEqual([expect.objectContaining({ answer: "reply", option: "足さない", reason: "来月に見直す" })]);
});

test("取り次ぎの選択肢を選び記述を空にした質問の回答は、元の選択肢の名前だけを渡し、記述を渡さない（#1489）", async ({ page }) => {
  const world = worldOf();
  await open(page, world, `/approvals?item=approval%3A${ID}`);
  const answers = main(page).locator("[data-relay-answer]");
  await answers.getByRole("radio", { name: /今月だけ足す/ }).check();
  await answers.getByRole("button", { name: "回答する", exact: true }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "approvals.answer").map((c) => c.item)).toEqual([expect.objectContaining({ answer: "reply", option: "足す" })]);
  expect(world.calls.find((c) => c.name === "approvals.answer")?.item).not.toHaveProperty("reason");
});

test("前の版が作った、当たる先の無い取り次ぎの資料でも、名前が元の選択肢と同じなら、その名前を選択肢として渡す（#1489）", async ({ page }) => {
  const world = worldOf();
  const relay = RELAYED["relay"] as Row;
  const options = [{ label: "足す", description: "月の費用が増える" }, { label: "足さない", description: "1 週間遅れる" }];
  world.replies["approvals.get"] = { ok: true, item: { ...RELAYED, relay: { ...relay, options, recommendation: { option: "足す", reason: "今週に要る" } } } };
  await open(page, world, `/approvals?item=approval%3A${ID}`);
  const answers = main(page).locator("[data-relay-answer]");
  await answers.getByRole("radio", { name: /足さない/ }).check();
  await answers.getByRole("button", { name: "回答する", exact: true }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "approvals.answer").map((c) => c.item)).toEqual([expect.objectContaining({ answer: "reply", option: "足さない" })]);
});

test("前の版の取り次ぎの資料（要約だけで、読む資料が抜粋を持つ）も、同じ並びで出し、長い 1 行の抜粋を開いてもページが横に広がらない（#1449・#1488）", async ({ page }) => {
  const world = worldOf();
  const { decide: _decide, points: _points, ...relay } = RELAYED["relay"] as Row;
  world.replies["approvals.get"] = { ok: true, item: { ...RELAYED, relay: { ...relay, summary: "共有の検証環境は来週まで埋まっていて、待つと #34 の完了が 1 週間遅れます。", evidence: LONG_EVIDENCE } } };
  await open(page, world, `/approvals?item=approval%3A${ID}`);
  const outline = main(page).locator('[data-part="outline"]');
  await expect(outline.locator('[data-outline="decide"]')).toContainText(String(relay["title"]));
  expect(await outline.locator("[data-outline]").evaluateAll((all) => all.map((e) => e.getAttribute("data-outline")))).toEqual(["decide", "recommendation", "points", "options", "documents"]);
  await expect(outline.locator('[data-outline="points"]')).toContainText("共有の検証環境は来週まで埋まっていて");
  await expect(outline.locator("[data-document]")).toHaveCount(LONG_EVIDENCE.length);
  expect(await spilledText(page, '[data-part="outline"] li')).toEqual([]);
});
