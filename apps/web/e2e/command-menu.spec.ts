import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 会話の入力欄の命令の候補（#1492。local-conversation.md の「命令の候補」）。
// 欄の先頭の / で、その会話で使える命令を出して絞り込み、↑・↓・Enter・Tab・Esc と押す操作で選ぶ。閉じているときの欄の動きは変えない

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const STOP_ID = "inp_01935b4e-7c2a-7d10-8f3e-00000000e390";
const COMMANDS = {
  skills: [
    { name: "ndf:release", description: "Release a merged change." },
    { name: "ndf:cross-review", description: "Review a PR with several AIs." },
    { name: "ndf:backlog-refinement", description: "Tidy the issue list." },
  ],
  builtins: ["compact", "clear"],
};

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const box = (page: Page) => page.locator(".nd-composer-box");
const field = (page: Page) => box(page).locator("textarea");
const menu = (page: Page) => page.getByRole("listbox", { name: "命令の候補" });
const options = (page: Page) => menu(page).getByRole("option");
const names = async (page: Page): Promise<string[]> => await options(page).evaluateAll((rows) => rows.map((row) => row.getAttribute("data-command") ?? ""));
const selected = (page: Page) => menu(page).locator("[aria-selected='true']");
const called = (world: LocalWorld, name: string) => world.calls.filter((c) => c.name === name).map((c) => c.item);
const sent = (world: LocalWorld) => called(world, "local_inputs.create").map((item) => item["answers"]);

async function openChat(page: Page, commands: unknown, kind = "working"): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "acme-app" }, state: { kind, at: new Date().toISOString() }, commands }) });
  world.replies["local_inputs.list"] = listOf([]);
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } };
  world.replies["local_inputs.interrupt"] = { ok: true, item: { input_id: STOP_ID } };
  world.replies["session_queues.list"] = listOf([]);
  pushLines(world, [humanLine(0)]);
  await serveLocal(page, world);
  await signIn(page, urlOf().replace("/c/dev-0/", `/c/${SES}/`));
  await expect(page.locator("main .nd-chat-flow").first()).toContainText("発言 0");
  return world;
}

test("欄の先頭の / で候補を出し、打つと絞り込み、当たりが無ければ閉じる。文の途中の / では出さない", async ({ page }) => {
  await openChat(page, COMMANDS);
  await field(page).focus();
  await page.keyboard.type("/");
  await expect(menu(page)).toBeVisible();
  // 組み込みの命令を先に、あとは名前の順
  expect(await names(page)).toEqual(["clear", "compact", "ndf:backlog-refinement", "ndf:cross-review", "ndf:release"]);
  await expect(menu(page).locator("[data-command='compact']")).toContainText("[まとめ方の指示]");
  await expect(menu(page).locator("[data-command='ndf:release']")).toContainText("Release a merged change.");
  await expect(field(page)).toHaveAttribute("aria-activedescendant", (await selected(page).getAttribute("id"))!);
  expect((await new AxeBuilder({ page }).include(".nd-composer").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("open.png") });

  // 名前の頭で当たるものを先に、名前の中の語の頭で当たるものを後に。: と - は無視する
  await page.keyboard.type("re");
  expect(await names(page)).toEqual(["ndf:backlog-refinement", "ndf:cross-review", "ndf:release"]);
  await page.keyboard.type("v");
  expect(await names(page)).toEqual(["ndf:cross-review"]);
  await field(page).fill("/ndfcross");
  expect(await names(page)).toEqual(["ndf:cross-review"]);
  await field(page).fill("/zzz");
  await expect(menu(page)).toHaveCount(0);
  // 名前の後ろに空白を打つと閉じる
  await field(page).fill("/compact ");
  await expect(menu(page)).toHaveCount(0);

  for (const text of ["見て /tmp/notes.md", "https://example.com/c", "/tmp/notes.md", "1 行目\n/compact"]) {
    await field(page).fill(text);
    await expect(menu(page)).toHaveCount(0);
  }
});

test("↑・↓ で選び、Enter と Tab と押す操作で欄に入れて送らない。Esc は一覧だけを閉じ、応答を止めない", async ({ page }) => {
  const world = await openChat(page, COMMANDS);
  await field(page).focus();
  await page.keyboard.type("/");
  await expect(selected(page)).toHaveAttribute("data-command", "clear");
  // 端で止まる
  await page.keyboard.press("ArrowUp");
  await expect(selected(page)).toHaveAttribute("data-command", "clear");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(selected(page)).toHaveAttribute("data-command", "ndf:backlog-refinement");
  await expect(field(page)).toHaveValue("/");
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("/ndf:backlog-refinement ");
  await expect(menu(page)).toHaveCount(0);
  await expect(field(page)).toBeFocused();
  expect(sent(world)).toEqual([]);
  // 続けて引数を書いて、Enter で送る
  await page.keyboard.type("先週の分");
  await page.keyboard.press("Enter");
  await expect.poll(() => sent(world)).toEqual([["/ndf:backlog-refinement 先週の分"]]);

  await field(page).focus();
  await page.keyboard.type("/com");
  await page.keyboard.press("Tab");
  await expect(field(page)).toHaveValue("/compact ");
  await expect(field(page)).toBeFocused();

  // 押して選ぶ
  await field(page).fill("/ndf");
  await menu(page).locator("[data-command='ndf:release']").click();
  await expect(field(page)).toHaveValue("/ndf:release ");
  await expect(field(page)).toBeFocused();

  // Esc は一覧だけを閉じ、書きかけを残す。同じ文の間は開き直さず、打つと開く
  await field(page).fill("/cl");
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expect(field(page)).toHaveValue("/cl");
  expect(called(world, "local_inputs.interrupt")).toEqual([]);
  await page.keyboard.press("ArrowDown");
  await expect(menu(page)).toHaveCount(0);
  await page.keyboard.type("e");
  await expect(menu(page)).toBeVisible();
});

test("候補が閉じているときの Enter・↑・Esc は今のまま。日本語の変換中は候補を動かさない", async ({ page }) => {
  const world = await openChat(page, COMMANDS);
  await field(page).focus();
  // ↑ は送った文をたどる
  await page.keyboard.press("ArrowUp");
  await expect(field(page)).toHaveValue("発言 0");
  await field(page).fill("");

  // 変換中のキーは、変換に使う
  await page.keyboard.type("/");
  await expect(selected(page)).toHaveAttribute("data-command", "clear");
  await field(page).evaluate((el) => {
    for (const key of ["ArrowDown", "Enter", "Tab", "Escape"]) el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, isComposing: true }));
  });
  await expect(selected(page)).toHaveAttribute("data-command", "clear");
  await expect(field(page)).toHaveValue("/");
  await expect(menu(page)).toBeVisible();

  // 閉じているときの Esc は応答を止める
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  expect(called(world, "local_inputs.interrupt")).toEqual([]);
  await field(page).fill("");
  await page.keyboard.press("Escape");
  await expect.poll(() => called(world, "local_inputs.interrupt")).toHaveLength(1);

  // 閉じているときの Enter は送る。この会話の命令でない / の文は、命令としては動かないと知らせる
  await field(page).fill("/deploy now");
  await expect(page.locator(".nd-composer [data-part='not-command']")).toContainText("Claude に頼む文として送ります");
  await page.keyboard.press("Enter");
  await expect.poll(() => sent(world)).toEqual([["/deploy now"]]);
});

test("スマートフォンの幅（360 px × 640 px）でも、一覧は欄と送るボタンを隠さず、押して選べる", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await openChat(page, COMMANDS, "waiting");
  await field(page).fill("/");
  await expect(menu(page)).toBeVisible();
  const [list, field_, send] = await Promise.all([menu(page).boundingBox(), field(page).boundingBox(), box(page).getByRole("button", { name: "送る", exact: true }).boundingBox()]);
  expect(list!.y + list!.height).toBeLessThanOrEqual(field_!.y);
  expect(list!.y + list!.height).toBeLessThanOrEqual(send!.y);
  expect(list!.y).toBeGreaterThanOrEqual(0);
  expect(list!.x).toBeGreaterThanOrEqual(0);
  expect(list!.x + list!.width).toBeLessThanOrEqual(360);
  expect(await smallTargets(page)).toEqual([]);
  for (const row of await options(page).all()) {
    const at = await row.boundingBox();
    if (at !== null && at.y >= list!.y && at.y + at.height <= list!.y + list!.height) expect(at.height).toBeGreaterThanOrEqual(44);
  }
  await page.screenshot({ path: test.info().outputPath("phone.png") });
  // 入りきらない行は、一覧の中で送って押す
  const last = menu(page).locator("[data-command='ndf:release']");
  await last.scrollIntoViewIfNeeded();
  await last.click();
  await expect(field(page)).toHaveValue("/ndf:release ");
});

test("一覧を受け取れない版の nd ランタイムの会話では、/ を打っても候補を出さず、今までどおり文を送れる", async ({ page }) => {
  const world = await openChat(page, null);
  await field(page).focus();
  await page.keyboard.type("/clear");
  await expect(menu(page)).toHaveCount(0);
  await expect(field(page)).not.toHaveAttribute("aria-autocomplete", "list");
  await expect(page.locator(".nd-composer [data-part='not-command']")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect.poll(() => sent(world)).toEqual([["/clear"]]);
});
