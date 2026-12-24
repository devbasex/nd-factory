import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 入力欄の右のボタンが、状態に合わせて「送る」「送信を取り下げる」「応答を止める」に替わること（#765）

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const STOP_ID = "inp_01935b4e-7c2a-7d10-8f3e-00000000e390";

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const box = (page: Page) => page.locator(".nd-composer-box");
const field = (page: Page) => box(page).locator("textarea");
const button = (page: Page, name: string) => box(page).getByRole("button", { name, exact: true });
const note = (page: Page) => page.locator('.nd-composer [data-part="stop"]');
const stateOf = (kind: string, over: Record<string, unknown> = {}) => sessionRow({ container_id: SES, place: { name: "acme-app" }, place_state: "running", state: { kind, at: new Date().toISOString(), ...over } });
const messageOf = (n: number, text: string, state = "pending") => ({ input_id: `inp_01935b4e-7c2a-7d10-8f3e-00000000e30${n}`, question_id: null, answers: [text], state, created_at: new Date().toISOString() });
const stopOf = (state: string) => ({ input_id: STOP_ID, question_id: null, answers: [], interrupt: true, state, created_at: new Date().toISOString() });
const called = (world: LocalWorld, name: string) => world.calls.filter((c) => c.name === name).map((c) => c.item);

async function openChat(page: Page, kind: string, inputs: readonly unknown[] = []): Promise<LocalWorld> {
  const world = newWorld({ session: stateOf(kind) });
  world.replies["local_inputs.list"] = listOf(inputs);
  world.replies["local_inputs.interrupt"] = { ok: true, item: { input_id: STOP_ID } };
  world.replies["session_queues.list"] = listOf([]);
  pushLines(world, [humanLine(0)]);
  await serveLocal(page, world);
  await signIn(page, urlOf().replace("/c/dev-0/", `/c/${SES}/`));
  await expect(page.locator("main .nd-chat-flow").first()).toContainText("発言 0");
  return world;
}

test("状態ごとにボタンが替わる。文があればいつも「送る」で、裏の作業だけのときと何も動いていないときは押せない「送る」", async ({ page }) => {
  const world = await openChat(page, "waiting", []);
  await expect(button(page, "送る")).toBeDisabled();

  world.session = stateOf("working");
  await expect(button(page, "応答を止める")).toBeEnabled();
  // 欄のボタンは、画像を添えるボタン・音声入力・「応答を止める」だけ。「送る」は並べない（#1045 で画像を添えるボタン、#1605 で音声入力が加わった）
  await expect(box(page).getByRole("button")).toHaveCount(3);
  await expect(button(page, "画像を添える")).toBeVisible();
  await expect(button(page, "音声入力を始める")).toBeVisible();
  await expect(button(page, "送る")).toHaveCount(0);
  await expect(button(page, "応答を止める")).toHaveAttribute("title", "応答を止める");
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include(".nd-composer").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("stop.png") });
  await field(page).fill("書きかけ");
  await expect(button(page, "送る")).toBeEnabled();
  await field(page).fill("");
  await expect(button(page, "応答を止める")).toBeEnabled();

  world.session = stateOf("waiting", { background: { count: 1, since: new Date().toISOString() } });
  await expect(button(page, "送る")).toBeDisabled();
});

test("送信待ちは、応答中でも取り下げが先で、最後の 1 つから欄へ戻る。文の下に取り下げるボタンは無い", async ({ page }) => {
  const world = await openChat(page, "working", [messageOf(1, "一つ目"), messageOf(2, "二つ目\n続き")]);
  // 送信待ちの文は会話の末尾の行に出し、行に取り下げるボタンは置かない（#1044）
  const rows = page.locator('main .nd-chat-flow li').filter({ has: page.locator('[data-part="sent-state"]') });
  await expect(rows).toHaveCount(2);
  await expect(rows.getByRole("button", { name: "送信を取り下げる" })).toHaveCount(0);
  world.replies["local_inputs.withdraw"] = { ok: true, item: { input_id: messageOf(2, "").input_id } };
  await expect(button(page, "送信を取り下げる")).toBeEnabled();
  world.replies["local_inputs.list"] = listOf([messageOf(1, "一つ目"), messageOf(2, "二つ目\n続き", "withdrawn")]);
  await button(page, "送信を取り下げる").click();
  await expect(field(page)).toHaveValue("二つ目\n続き");
  await expect(field(page)).toBeFocused();
  expect(called(world, "local_inputs.withdraw")).toMatchObject([{ input_id: messageOf(2, "").input_id }]);
  await expect(rows).toHaveCount(1);
  await expect(button(page, "送る")).toBeEnabled();
  await field(page).fill("");
  await expect(button(page, "送信を取り下げる")).toBeEnabled();
});

test("取り下げる前に渡っていたら、そう出して、欄に文を戻さない", async ({ page }) => {
  const world = await openChat(page, "working", [messageOf(1, "一つ目")]);
  world.replies["local_inputs.withdraw"] = { ok: false, status: 409, reason: "already_delivered" };
  await button(page, "送信を取り下げる").click();
  await expect(page.locator(".nd-chat-dock").getByRole("alert")).toContainText("もう渡した後なので取り下げられません");
  await expect(field(page)).toHaveValue("");
});

test("キーボードで応答を止めると、止まるまで「止めています」を出し、終わると結果を出す。空の Enter では止めない", async ({ page }) => {
  const world = await openChat(page, "working");
  await expect(button(page, "応答を止める")).toBeEnabled();
  await field(page).focus();
  await page.keyboard.press("Enter");
  expect(called(world, "local_inputs.interrupt")).toEqual([]);
  world.replies["local_inputs.list"] = listOf([stopOf("pending")]);
  // 欄の次は音声入力のボタン、その次が「応答を止める」
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(button(page, "応答を止める")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(note(page)).toContainText("応答を止めています");
  await expect(note(page)).toHaveAttribute("role", "status");
  await expect(button(page, "応答を止める")).toBeDisabled();
  await expect(field(page)).toBeFocused();
  expect(called(world, "local_inputs.interrupt")).toMatchObject([{ container_id: SES, session_id: "organizer-1" }]);
  world.session = stateOf("waiting");
  world.replies["local_inputs.list"] = listOf([stopOf("delivered")]);
  await expect(note(page)).toContainText("応答を止めました");
  await expect(button(page, "送る")).toBeDisabled();
  // 止めた後も、同じ会話へ続けて送れる
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: messageOf(3, "").input_id } };
  await field(page).fill("続けて");
  await button(page, "送る").click();
  await expect(field(page)).toHaveValue("");
  await expect.poll(() => called(world, "local_inputs.create")).toMatchObject([{ answers: ["続けて"] }]);
});

test("応答がもう終わっていたら、そう出す。フロントから始めていない会話には、止めるボタンを出さない", async ({ page }) => {
  const world = await openChat(page, "working");
  world.replies["local_inputs.list"] = listOf([stopOf("failed")]);
  await button(page, "応答を止める").click();
  await expect(note(page)).toContainText("応答はもう終わっていました");
  world.session = sessionRow({ state: { kind: "working", at: new Date().toISOString() } });
  world.replies["local_inputs.list"] = listOf([]);
  await page.goto(urlOf());
  await expect(page.locator('.nd-activity[data-activity="thinking"], .nd-activity').first()).toBeVisible();
  await expect(button(page, "送る")).toBeDisabled();
});

test("中継が会話を切り替えた後は、今の会話の応答を止め、文も今の会話へ送る", async ({ page }) => {
  const world = await openChat(page, "waiting");
  const at = new Date().toISOString();
  world.others = [stateOf("working", { since: at }), world.session!].map((row, i) => (i === 0 ? { ...row, session_id: "next-1", continues: "organizer-1", started_at: at } : { ...row, state: { kind: "ended", at } }));
  world.session = world.others[0]!;
  world.others = world.others.slice(1);
  await expect(button(page, "応答を止める")).toBeEnabled({ timeout: 15_000 });
  await button(page, "応答を止める").click();
  await expect.poll(() => called(world, "local_inputs.interrupt")).toMatchObject([{ container_id: SES, session_id: "next-1" }]);
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: messageOf(3, "").input_id } };
  await field(page).fill("続けて");
  await button(page, "送る").click();
  await expect.poll(() => called(world, "local_inputs.create")).toMatchObject([{ session_id: "next-1", answers: ["続けて"] }]);
});
