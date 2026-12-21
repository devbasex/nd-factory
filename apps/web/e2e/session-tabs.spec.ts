import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// セッションのタブ（docs/nd-factory/panel-layout.md の「セッションのタブ」「URL と戻る」「見えないパネル」、#1644）。1024 px 以上で、
// 一覧で選ぶとプレビューのタブで開き次で入れ替わる・ダブルクリックと入力で固定・開いている会話を選ぶとそのタブへ移る・2 つを並べて別々に送れる・
// URL がフォーカスした会話を指す・「戻る」で前の会話に戻る・見えない会話の本文を読み直さない・下書きがタブの移動で残る

test.skip(({ viewport }) => viewport!.width < 1024, "パネルの配置で描く幅だけで見る");

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

// 3 つの会話。organizer-1 は「発言 1」、organizer-2 は「発言 2」、organizer-3 は「発言 3」を持つ
const NAMES = { "organizer-1": "acme-organizer", "organizer-2": "beta-organizer", "organizer-3": "gamma-organizer" } as const;
type Id = keyof typeof NAMES;

function threeSessions(): LocalWorld {
  const world = newWorld({ others: [sessionRow({ session_id: "organizer-2", name: NAMES["organizer-2"] }), sessionRow({ session_id: "organizer-3", name: NAMES["organizer-3"] })] });
  (Object.keys(NAMES) as Id[]).forEach((id, i) => {
    const lines = newWorld();
    pushLines(lines, [humanLine(i + 1)]);
    world.chunksOf[id] = lines.chunks;
  });
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } };
  return world;
}

const pathOf = (id: Id) => urlOf().replace("organizer-1", id);
const listed = (page: Page, id: Id) => page.locator(`.nd-sessions [data-local-session="${id}"]`).getByRole("link");
// チャットのタブ（題の要素）と、そのタブのある組
const tabOf = (page: Page, id: Id) => page.locator(`.nd-panels [data-layout-tab="chat"][data-layout-panel$="/${id}"]`);
const groupOf = (page: Page, id: Id) => page.locator(`.nd-panels .dv-groupview:has([data-layout-panel$="/${id}"])`);
const composerOf = (page: Page, id: Id) => groupOf(page, id).locator(".nd-composer textarea");
const chatTabs = (page: Page) => page.locator('.nd-panels [data-layout-tab="chat"]');
// 見えている会話の本文（選んでいないタブは DOM から外れる）
const shownFlows = (page: Page) => page.locator("main .nd-chat-flow");
const readsOf = (world: LocalWorld, id: Id) => world.calls.filter((c) => c.name === "local_messages.list" && c.item["session_id"] === id).length;

test("一覧で選ぶとプレビューのタブで開いて次で入れ替わり、ダブルクリックと入力で固定し、開いている会話を選ぶとそのタブへ移る。URL はフォーカスした会話を指し、「戻る」で前の会話へ戻り、下書きはタブを移っても残る", async ({ page }) => {
  await serveLocal(page, threeSessions());
  await signIn(page, urlOf());
  await expect(shownFlows(page)).toContainText("発言 1");
  await expect(tabOf(page, "organizer-1")).toHaveText(NAMES["organizer-1"]);
  await expect(tabOf(page, "organizer-1")).toHaveAttribute("data-preview", "true");
  // プレビューのタブは題を斜体で出す
  expect(await tabOf(page, "organizer-1").locator(".dv-default-tab-content").evaluate((e) => getComputedStyle(e).fontStyle)).toBe("italic");

  // 次に選んだ会話が、プレビューのタブと入れ替わる
  await listed(page, "organizer-2").click();
  await expect(page).toHaveURL(pathOf("organizer-2"));
  await expect(shownFlows(page)).toContainText("発言 2");
  await expect(chatTabs(page)).toHaveCount(1);
  await expect(tabOf(page, "organizer-2")).toHaveAttribute("data-preview", "true");

  // ダブルクリックで固定すると、次に選んだ会話は隣のタブに開く
  await tabOf(page, "organizer-2").dblclick();
  await expect(tabOf(page, "organizer-2")).not.toHaveAttribute("data-preview");
  await listed(page, "organizer-3").click();
  await expect(page).toHaveURL(pathOf("organizer-3"));
  await expect(shownFlows(page)).toContainText("発言 3");
  await expect(chatTabs(page)).toHaveText([NAMES["organizer-2"], NAMES["organizer-3"]]);
  await expect(tabOf(page, "organizer-3")).toHaveAttribute("data-preview", "true");

  // 入力欄に文字を入れると固定する
  await composerOf(page, "organizer-3").fill("書きかけの指示");
  await expect(tabOf(page, "organizer-3")).not.toHaveAttribute("data-preview");

  // 「戻る」で前に開いた会話へ戻り、「進む」で戻す。タブは閉じない
  await page.goBack();
  await expect(page).toHaveURL(pathOf("organizer-2"));
  await expect(shownFlows(page)).toContainText("発言 2");
  await page.goForward();
  await expect(page).toHaveURL(pathOf("organizer-3"));
  await expect(chatTabs(page)).toHaveCount(2);

  // 開いている会話を一覧で選ぶと、そのタブへ移る。フォーカスの移動なので履歴に積まない
  const before = await page.evaluate(() => history.length);
  await listed(page, "organizer-2").click();
  await expect(page).toHaveURL(pathOf("organizer-2"));
  await expect(shownFlows(page)).toContainText("発言 2");
  await expect(chatTabs(page)).toHaveCount(2);
  expect(await page.evaluate(() => history.length)).toBe(before);

  // タブを押して戻ると、書きかけが残っている
  await tabOf(page, "organizer-3").click();
  await expect(page).toHaveURL(pathOf("organizer-3"));
  await expect(composerOf(page, "organizer-3")).toHaveValue("書きかけの指示");
});

test("2 つの会話を並べると、それぞれの入力欄に送る先の名前を出し、別々に送れる。URL はフォーカスした会話を指す", async ({ page }) => {
  const world = threeSessions();
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(shownFlows(page)).toContainText("発言 1");
  await tabOf(page, "organizer-1").dblclick();
  await listed(page, "organizer-2").click();
  await expect(chatTabs(page)).toHaveCount(2);
  // 同じ組の「⋯」の「右に分ける」で、選んでいる会話を右の組へ移す
  await groupOf(page, "organizer-2").locator(".nd-layout-menu > .nd-menu-button").click();
  await page.locator('.nd-layout-menu [data-control="split-right"]').click();
  await expect(shownFlows(page)).toHaveCount(2);
  const [left, right] = await Promise.all([groupOf(page, "organizer-1").boundingBox(), groupOf(page, "organizer-2").boundingBox()]);
  expect(right!.x).toBeGreaterThan(left!.x);
  await expect(composerOf(page, "organizer-1")).toHaveAttribute("placeholder", `${NAMES["organizer-1"]} へ送る`);
  await expect(composerOf(page, "organizer-2")).toHaveAttribute("placeholder", `${NAMES["organizer-2"]} へ送る`);

  await composerOf(page, "organizer-1").click();
  await expect(page).toHaveURL(pathOf("organizer-1"));
  await composerOf(page, "organizer-1").fill("左へ送る文");
  await page.keyboard.press("Enter");
  await composerOf(page, "organizer-2").click();
  await expect(page).toHaveURL(pathOf("organizer-2"));
  await composerOf(page, "organizer-2").fill("右へ送る文");
  await page.keyboard.press("Enter");
  const sent = () => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => [c.item["session_id"], c.item["answers"]]);
  await expect.poll(sent).toEqual([
    ["organizer-1", ["左へ送る文"]],
    ["organizer-2", ["右へ送る文"]],
  ]);
  const { violations } = await new AxeBuilder({ page }).include(".nd-panels-root").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
});

test("選んでいないタブの会話は本文を読み直さず、選び直すと読み直しを再開する", async ({ page }) => {
  const world = threeSessions();
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(shownFlows(page)).toContainText("発言 1");
  await tabOf(page, "organizer-1").dblclick();
  await listed(page, "organizer-2").click();
  await expect(shownFlows(page)).toContainText("発言 2");
  // 読み直しの間隔（2 秒）の 3 回分を待つ。見えている会話は読み直し、隠れた会話は読まない
  const hidden = readsOf(world, "organizer-1");
  const shown = readsOf(world, "organizer-2");
  await page.waitForTimeout(6500);
  expect(readsOf(world, "organizer-1")).toBe(hidden);
  expect(readsOf(world, "organizer-2")).toBeGreaterThanOrEqual(shown + 2);
  await tabOf(page, "organizer-1").click();
  await expect.poll(() => readsOf(world, "organizer-1")).toBeGreaterThan(hidden);
  const back = readsOf(world, "organizer-2");
  await page.waitForTimeout(4500);
  expect(readsOf(world, "organizer-2")).toBe(back);
});

test("URL のチャットのタブを閉じると残った会話へ移り、最後の会話を閉じると一覧の案内を出す", async ({ page }) => {
  await serveLocal(page, threeSessions());
  await signIn(page, urlOf());
  await expect(shownFlows(page)).toContainText("発言 1");
  await tabOf(page, "organizer-1").dblclick();
  await listed(page, "organizer-2").click();
  await expect(chatTabs(page)).toHaveCount(2);
  // 確認を出さずに閉じる
  await page.locator('.nd-panels .dv-tab:has([data-layout-panel$="/organizer-2"]) .dv-default-tab-action').click();
  await expect(page).toHaveURL(pathOf("organizer-1"));
  await expect(shownFlows(page)).toContainText("発言 1");
  await page.locator('.nd-panels .dv-tab:has([data-layout-panel$="/organizer-1"]) .dv-default-tab-action').click();
  await expect(page).toHaveURL(/\/$/);
  await expect(chatTabs(page)).toHaveCount(0);
  await expect(page.locator('[data-guide="choose"]')).toBeVisible();
});
