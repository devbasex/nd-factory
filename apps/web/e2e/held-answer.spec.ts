import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { storeCount } from "./support/device-db.ts";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";
import { materialPanel } from "./support/panel.ts";

// 応答だけを失った承認の回答を、フロントが自分で確かめ直す（#1840）。届いた回答は「送れなかった操作」に残さない。
// 届いていなければ、何への回答か（依頼の題・プロジェクト・項目の名前つきの内容）と「対象を開く」を出し、内部の値（reply）は出さない

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const ASK = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => sample.item).find((item) => item["gate"] === "ask")!;
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const PROJECTS = (sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!;
const { machine_id: MACHINE, container_id: CONTAINER } = ASK["place"] as { machine_id: string; container_id: string };
const ID = String(ASK["approval_id"]);
const PROJECT = String(ASK["project_id"]);
const PROJECT_NAME = String(PROJECTS.items.find((p) => p["project_id"] === PROJECT)!["name"]);
const SESSION = `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1`;
const PANEL = `${SESSION}?panel=question&id=${ID}`;

// 依頼を読むと、送った回答（足さない）で答え済み
const ANSWERED = {
  ...ASK,
  state: "answered",
  waiting_since: null,
  version: Number(ASK["version"]) + 1,
  can_answer: false,
  answer: { word: "reply", reason: null, option: "足さない", step: null, answered_by_name: SELF.display_name, answered_at: "2026-12-21T15:48:00.000Z" },
};

function worldOf(): LocalWorld {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "dev" } }) });
  pushLines(world, [humanLine(1)]);
  world.replies = {
    "projects.list": PROJECTS,
    "approvals.list": listOf(ROWS.filter((row) => row["approval_id"] === ID)),
    "approvals.get": { ok: true, item: ASK },
  };
  return world;
}

// 回答の送信は、サーバーに届くが応答を失う（通信の失敗）。arrived が真なら、届いた回答で依頼を答え済みにする
async function loseAnswerReplies(page: Page, world: LocalWorld, arrived: boolean): Promise<{ keys: unknown[] }> {
  const sent = { keys: [] as unknown[] };
  await page.route("**/v1/approvals/answer", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const [item] = route.request().postDataJSON() as Row[];
    sent.keys.push(item!["idempotency_key"]);
    if (arrived) world.replies["approvals.get"] = { ok: true, item: ANSWERED };
    await route.abort("failed");
  });
  return sent;
}

async function answerInPanel(page: Page, sent: { keys: unknown[] }, locale: "ja" | "en" = "ja") {
  const panel = materialPanel(page, locale === "ja" ? "判断資料" : "Decision material");
  // サインインの戻りの移動が終わり、資料を出してから、端末のデータを開き終えるのを待って押す
  await expect(panel.getByRole("radio", { name: /足さない/ })).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => storeCount(page, "keys"), { timeout: 10_000 }).toBeGreaterThan(0);
  await panel.getByRole("radio", { name: /足さない/ }).check();
  await panel.getByRole("button", { name: locale === "ja" ? "回答する" : "Reply", exact: true }).click();
  // 送り直しを待つ間に、記録が端末に残る。回答がサーバーに届いてから、ページを離れる
  await expect.poll(() => storeCount(page, "held"), { timeout: 5_000 }).toBe(1);
  await expect.poll(() => sent.keys.length, { timeout: 5_000 }).toBeGreaterThan(0);
}

async function open(page: Page, world: LocalWorld, self: Row = SELF) {
  await stubNetwork(page, { loginReady: true, finishLogin: true, answer: (op) => (op === "users.get" ? { status: 200, json: [{ ok: true, item: self }] } : undefined) });
  await serveLocal(page, world);
  await signIn(page, PANEL);
}

// ページを離れて（前のページの送り直しとロックを終わらせて）から開き直す。狭い幅では判断資料のパネルが帯を覆うので、
// 一覧を開く場面はパネルを閉じた会話を開く
async function leaveAndReopen(page: Page, path = PANEL) {
  await page.goto("about:blank");
  await page.goto(path);
}

const banner = (page: Page) => page.locator(".nd-banner, [role=status]").filter({ hasText: /送れなかった操作|could not be sent/ });

test("回答がサーバーに届いて応答だけを失ったとき、ページを開き直しても「送れなかった操作」に残らない。確かめ直しは同じキーで送る", async ({ page }) => {
  test.setTimeout(60_000);
  const world = worldOf();
  await open(page, world);
  const sent = await loseAnswerReplies(page, world, true);
  await answerInPanel(page, sent);
  // 送り直しを待っている間にページを離れ、開き直す
  await leaveAndReopen(page);
  await expect.poll(() => storeCount(page, "held"), { timeout: 15_000 }).toBe(0);
  await expect(banner(page)).toHaveCount(0);
  expect(new Set(sent.keys).size).toBe(1);
});

test("まだ待っている依頼では、届いていないことと、依頼を開いて回答し直す道を出す。一覧は題・プロジェクト・項目の名前つきの内容を出し、reply を出さない", async ({ page }) => {
  test.setTimeout(60_000);
  const world = worldOf();
  await open(page, world);
  const sent = await loseAnswerReplies(page, world, false);
  await answerInPanel(page, sent);
  await leaveAndReopen(page, SESSION);
  await expect(banner(page)).toContainText("送れなかった操作が 1 件あります", { timeout: 15_000 });
  await banner(page).getByRole("button", { name: "内容を確認する", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "送れなかった操作" });
  const held = dialog.locator(".nd-held-item");
  await expect(held.locator('[data-part="held-reason"]')).toContainText("回答は届いていません");
  await expect(held).toContainText(String(ASK["title"]));
  await expect(held).toContainText(PROJECT_NAME);
  await expect(held.locator('[data-part="held-sent"]')).toContainText("選んだ選択肢");
  await expect(held.locator('[data-part="held-sent"]')).toContainText("足さない");
  await expect(held).not.toContainText("reply");
  await held.getByRole("link", { name: "対象を開く" }).click();
  // 依頼を開くと、回答し直せる
  await expect(materialPanel(page, "判断資料").getByRole("button", { name: "回答する", exact: true })).toBeVisible({ timeout: 15_000 });
  // 確かめ直しでも、新しいキーを作って送らない
  expect(new Set(sent.keys).size).toBe(1);
});

test.describe("英語", () => {
  test.use({ locale: "en-US" });

  test("届いていない回答の一覧は、英語でも題・プロジェクト・項目の名前つきの内容と「対象を開く」を出し、reply を出さない", async ({ page }) => {
    test.setTimeout(60_000);
    const world = worldOf();
    await open(page, world, { ...SELF, locale: "en" });
    const sent = await loseAnswerReplies(page, world, false);
    await answerInPanel(page, sent, "en");
    await leaveAndReopen(page, SESSION);
    await expect(banner(page)).toContainText("1 operation could not be sent", { timeout: 15_000 });
    await banner(page).getByRole("button", { name: "Review", exact: true }).click();
    const held = page.locator(".nd-held-item");
    await expect(held.locator('[data-part="held-reason"]')).toContainText("The answer did not arrive");
    await expect(held).toContainText(String(ASK["title"]));
    await expect(held).toContainText(PROJECT_NAME);
    await expect(held.locator('[data-part="held-sent"]')).toContainText("足さない");
    await expect(held).not.toContainText("reply");
    await expect(held.getByRole("link", { name: "Open the target" })).toHaveAttribute("href", `/p/${PROJECT}/approvals/${ID}`);
  });
});
