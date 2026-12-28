import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 欄の上の止めるボタンが、「送る」と別に、状態に合わせて「送信を取り消す」「応答を止める」に替わること（#765・#2374）。
// 失敗・画像・PC が受け取った後の取り消しの分かれ道は、単体テスト（local-session・message-composer-escape・response-stop）が見る

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const STOP_ID = "inp_01935b4e-7c2a-7d10-8f3e-00000000e390";

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const box = (page: Page) => page.locator(".nd-composer-box");
const field = (page: Page) => box(page).locator("textarea");
const composer = (page: Page) => page.locator(".nd-composer");
const button = (page: Page, name: string) => composer(page).getByRole("button", { name, exact: true });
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

test("キーボードで応答を止めると、止まるまで「止めています」を出し、終わると結果を出す。空の Enter では止めない", async ({ page }) => {
  const world = await openChat(page, "working");
  await expect(button(page, "応答を止める")).toBeEnabled();
  await field(page).focus();
  await page.keyboard.press("Enter");
  expect(called(world, "local_inputs.interrupt")).toEqual([]);
  world.replies["local_inputs.list"] = listOf([stopOf("pending")]);
  // 欄の前は画像を添えるボタン、その前が「応答を止める」
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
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

const CREATED = messageOf(3, "").input_id;

/** 作成の返事を、呼ぶまで待たせる */
function holdCreate(world: LocalWorld): (reply: unknown) => void {
  let give!: (reply: unknown) => void;
  const held = new Promise<unknown>((resolve) => (give = resolve));
  world.replies["local_inputs.create"] = () => held;
  return give;
}

/** 取り下げを受けたら、一覧の文も取り下げたことにする */
function takeWithdraw(world: LocalWorld, text: string) {
  world.replies["local_inputs.withdraw"] = () => {
    world.replies["local_inputs.list"] = listOf([messageOf(3, text, "withdrawn")]);
    return { ok: true, item: { input_id: CREATED } };
  };
}

const sentRows = (page: Page) => page.locator('main .nd-chat-flow li').filter({ has: page.locator('[data-part="sent-state"]') });

test("作成の返事の前に取り消すと、返事が来てから取り下げ、文が書きかけの後ろへ 1 つだけ戻り、行が残らない", async ({ page }) => {
  const world = await openChat(page, "working");
  const reply = holdCreate(world);
  takeWithdraw(world, "間違えた文");
  await field(page).fill("間違えた文");
  await button(page, "送る").click();
  await expect.poll(() => called(world, "local_inputs.create")).toHaveLength(1);
  await expect(sentRows(page)).toHaveCount(1);
  await field(page).fill("書きかけ");
  await button(page, "送信を取り消す").click();
  await expect(note(page)).toContainText("送信を取り消しています");
  await expect(button(page, "送信を取り消す")).toBeDisabled();
  expect(called(world, "local_inputs.withdraw")).toEqual([]);

  world.replies["local_inputs.list"] = listOf([messageOf(3, "間違えた文")]);
  reply({ ok: true, item: { input_id: CREATED } });
  await expect(field(page)).toHaveValue("書きかけ\n間違えた文");
  expect(called(world, "local_inputs.withdraw")).toMatchObject([{ input_id: CREATED }]);
  await expect(sentRows(page)).toHaveCount(0);
  // 取り消しだけを行い、応答は止めない。すぐ直して送れ、もう一度押すと応答を止める
  expect(called(world, "local_inputs.interrupt")).toEqual([]);
  await expect(button(page, "送る")).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect.poll(() => called(world, "local_inputs.interrupt")).toHaveLength(1);
  await expect(field(page)).toHaveValue("書きかけ\n間違えた文");
});

test("幅 360 px でも、止めるボタンの文字が切れず、欄と「送る」が隠れない", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const world = await openChat(page, "working", [messageOf(1, "一つ目")]);
  const fits = async (name: string) => {
    await field(page).fill("書きかけ");
    const halt = button(page, name);
    await expect(halt).toBeInViewport({ ratio: 1 });
    expect(await halt.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
    await expect(field(page)).toBeInViewport({ ratio: 1 });
    await expect(button(page, "送る")).toBeInViewport({ ratio: 1 });
    // 押せる範囲は欄の枠の余白へ重なるが、欄には掛からない
    const [at, below] = [(await halt.boundingBox())!, (await field(page).boundingBox())!];
    expect(at.y + at.height).toBeLessThanOrEqual(below.y + 0.5);
    expect((await field(page).boundingBox())!.width).toBeGreaterThanOrEqual(150);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
  };
  await fits("送信を取り消す");
  await page.screenshot({ path: test.info().outputPath("cancel-phone.png") });
  world.replies["local_inputs.list"] = listOf([]);
  await fits("応答を止める");
  await field(page).blur();
  // 動いていることの文は、止めるボタンと同じ行に並び、重ならず、していることが省かれない
  const doing = page.locator('.nd-activity [data-part="activity-doing"]');
  await expect(doing).toBeVisible();
  expect(await doing.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const [line, halt] = [(await page.locator(".nd-activity").boundingBox())!, (await button(page, "応答を止める").boundingBox())!];
  expect(line.x + line.width).toBeLessThanOrEqual(halt.x + 0.5);
  expect(Math.abs(line.y - halt.y)).toBeLessThanOrEqual(1);
  expect(await page.locator(".nd-activity").evaluate((el) => [...el.querySelectorAll("span")].every((part) => part.getBoundingClientRect().right <= el.getBoundingClientRect().right + 0.5))).toBe(true);
  await page.screenshot({ path: test.info().outputPath("stop-phone.png") });
});

test.describe("PC が受け取った後の文（#2375）", () => {
  const TEXT = "間違えた文";
  const messageIn = (state: string) => ({ ...messageOf(3, TEXT, state), created_at: new Date().toISOString() });
  /** 待つ hook が渡した文が、会話ログに載った行 */
  const landedLine = () => {
    const content = `<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "x": （nd-factory のフロントから ops が送った）\n${TEXT}\n</system-reminder>`;
    return JSON.stringify({ type: "user", uuid: "u-sent", timestamp: new Date().toISOString(), origin: { kind: "task-notification" }, message: { role: "user", content } });
  };
  const openNew = async (page: Page, kind: string) => {
    const world = await openChat(page, kind);
    world.machine = { ...world.machine!, input_cancel: true };
    await page.reload();
    await expect(page.locator("main .nd-chat-flow").first()).toContainText("発言 0");
    return world;
  };

  test("「送る」から応答の終わりまで、止めるボタンが途切れない", async ({ page }) => {
    const world = await openNew(page, "waiting");
    const reply = holdCreate(world);
    const halt = page.locator(".nd-halt button");
    await field(page).fill(TEXT);
    await button(page, "送る").click();
    await expect(halt).toHaveText("送信を取り消す");
    // ここから、ボタンが無くなった描画を 1 回でも見たら残す
    await page.evaluate(() => {
      const seen = window as unknown as { haltGone: boolean };
      seen.haltGone = false;
      new MutationObserver(() => {
        if (document.querySelector(".nd-halt button") === null) seen.haltGone = true;
      }).observe(document.body, { childList: true, subtree: true });
    });
    const gone = () => page.evaluate(() => (window as unknown as { haltGone: boolean }).haltGone);
    world.replies["local_inputs.list"] = listOf([messageIn("pending")]);
    reply({ ok: true, item: { input_id: CREATED } });
    const row = sentRows(page);
    await expect(row).toContainText("送信中");
    world.replies["local_inputs.list"] = listOf([messageIn("claimed")]);
    await expect(row).toContainText("送りました");
    await expect(halt).toBeEnabled();
    // 会話に載ったが、応答が始まったことはまだ届いていない
    pushLines(world, [landedLine()]);
    world.replies["local_inputs.list"] = listOf([messageIn("delivered")]);
    await expect(halt).toHaveText("応答を止める");
    await expect(halt).toBeEnabled();
    world.session = stateOf("working", { since: new Date().toISOString() });
    // スマートフォンの幅では、欄に触れている間は隠れる
    await expect(page.locator('.nd-activity[data-activity="thinking"]')).toHaveCount(1);
    await expect(halt).toBeEnabled();
    expect(await gone()).toBe(false);
    world.session = { ...stateOf("waiting"), state: { kind: "waiting", at: new Date(Date.now() + 10_000).toISOString() } };
    await expect(halt).toHaveCount(0);
  });
});
