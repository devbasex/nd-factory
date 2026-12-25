import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// 欄の上の止めるボタンが、「送る」と別に、状態に合わせて「送信を取り消す」「応答を止める」に替わること（#765・#2374）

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

test("応答中は、書きかけがあっても「応答を止める」と「送る」が並ぶ。裏の作業だけのときと何も動いていないときは止めるボタンを出さない", async ({ page }) => {
  const world = await openChat(page, "waiting", []);
  await expect(button(page, "送る")).toBeDisabled();
  await expect(button(page, "応答を止める")).toHaveCount(0);

  world.session = stateOf("working");
  await expect(button(page, "応答を止める")).toBeEnabled();
  // 欄のボタンは、画像を添えるボタン・音声入力・「送る」（#1045 で画像を添えるボタン、#1605 で音声入力が加わった）
  await expect(box(page).getByRole("button")).toHaveCount(3);
  await expect(button(page, "画像を添える")).toBeVisible();
  await expect(button(page, "音声入力を始める")).toBeVisible();
  await expect(button(page, "送る")).toBeDisabled();
  await expect(button(page, "応答を止める")).toHaveText("応答を止める");
  await expect(button(page, "応答を止める")).toHaveAccessibleDescription("Esc でも止められます");
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include(".nd-composer").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("stop.png") });
  await field(page).fill("書きかけ");
  await expect(button(page, "送る")).toBeEnabled();
  await expect(button(page, "応答を止める")).toBeEnabled();
  world.replies["local_inputs.list"] = listOf([stopOf("delivered")]);
  await button(page, "応答を止める").click();
  await expect.poll(() => called(world, "local_inputs.interrupt")).toHaveLength(1);
  await expect(field(page)).toHaveValue("書きかけ");
  await field(page).fill("");

  world.session = stateOf("waiting", { background: { count: 1, since: new Date().toISOString() } });
  await expect(button(page, "送る")).toBeDisabled();
  await expect(button(page, "応答を止める")).toHaveCount(0);
});

test("送信待ちは、応答中でも取り下げが先で、最後の 1 つから欄へ戻る。文の下に取り下げるボタンは無い", async ({ page }) => {
  const world = await openChat(page, "working", [messageOf(1, "一つ目"), messageOf(2, "二つ目\n続き")]);
  // 送信待ちの文は会話の末尾の行に出し、行に取り下げるボタンは置かない（#1044）
  const rows = page.locator('main .nd-chat-flow li').filter({ has: page.locator('[data-part="sent-state"]') });
  await expect(rows).toHaveCount(2);
  await expect(rows.getByRole("button", { name: "送信を取り消す" })).toHaveCount(0);
  world.replies["local_inputs.withdraw"] = { ok: true, item: { input_id: messageOf(2, "").input_id } };
  await expect(button(page, "送信を取り消す")).toBeEnabled();
  world.replies["local_inputs.list"] = listOf([messageOf(1, "一つ目"), messageOf(2, "二つ目\n続き", "withdrawn")]);
  await button(page, "送信を取り消す").click();
  await expect(field(page)).toHaveValue("二つ目\n続き");
  await expect(field(page)).toBeFocused();
  expect(called(world, "local_inputs.withdraw")).toMatchObject([{ input_id: messageOf(2, "").input_id }]);
  await expect(rows).toHaveCount(1);
  await expect(button(page, "送る")).toBeEnabled();
  await field(page).fill("");
  await expect(button(page, "送信を取り消す")).toBeEnabled();
});

test("取り下げる前に渡っていたら、そう出して、欄に文を戻さない", async ({ page }) => {
  const world = await openChat(page, "working", [messageOf(1, "一つ目")]);
  world.replies["local_inputs.withdraw"] = { ok: false, status: 409, reason: "already_delivered" };
  await field(page).fill("書きかけ");
  await button(page, "送信を取り消す").click();
  await expect(page.locator(".nd-chat-dock").getByRole("alert")).toContainText("もう渡した後なので取り消せません");
  await expect(field(page)).toHaveValue("書きかけ");
});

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

for (const by of ["ボタン", "Esc"] as const) {
  test(`作成の返事の前に${by}で取り消すと、返事が来てから取り下げ、文が書きかけの後ろへ 1 つだけ戻り、行が残らない`, async ({ page }) => {
    const world = await openChat(page, "working");
    const reply = holdCreate(world);
    takeWithdraw(world, "間違えた文");
    await field(page).fill("間違えた文");
    await button(page, "送る").click();
    await expect.poll(() => called(world, "local_inputs.create")).toHaveLength(1);
    await expect(sentRows(page)).toHaveCount(1);
    await field(page).fill("書きかけ");
    if (by === "Esc") await page.keyboard.press("Escape");
    else await button(page, "送信を取り消す").click();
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
    if (by === "Esc") await page.keyboard.press("Escape");
    else await button(page, "応答を止める").click();
    await expect.poll(() => called(world, "local_inputs.interrupt")).toHaveLength(1);
    await expect(field(page)).toHaveValue("書きかけ\n間違えた文");
  });
}

test("作成の返事の前に取り消し、返事が失敗でも、文は 1 つだけ戻り、取り下げは送らない", async ({ page }) => {
  const world = await openChat(page, "waiting");
  const reply = holdCreate(world);
  await field(page).fill("届かない文");
  await button(page, "送る").click();
  await button(page, "送信を取り消す").click();
  reply({ ok: false, status: 409, reason: "question_closed" });
  await expect(field(page)).toHaveValue("届かない文");
  await expect(sentRows(page)).toHaveCount(0);
  await expect(button(page, "送信を取り消す")).toHaveCount(0);
  expect(called(world, "local_inputs.withdraw")).toEqual([]);
});

test("取り下げの返事を受け取れなくても、一覧で取り下げたと分かれば、文を 1 つだけ欄へ戻す", async ({ page }) => {
  const world = await openChat(page, "working");
  const reply = holdCreate(world);
  world.replies["local_inputs.withdraw"] = () => {
    world.replies["local_inputs.list"] = listOf([messageOf(3, "間違えた文", "withdrawn")]);
    return { ok: false, status: 500, reason: "internal_error" };
  };
  await field(page).fill("間違えた文");
  await button(page, "送る").click();
  await button(page, "送信を取り消す").click();
  reply({ ok: true, item: { input_id: CREATED } });
  await expect(field(page)).toHaveValue("間違えた文", { timeout: 20_000 });
  await expect(sentRows(page)).toHaveCount(0);
});

test("作成の返事の前に取り消しても、もう渡した後なら、そう出して文を戻さない", async ({ page }) => {
  const world = await openChat(page, "waiting");
  const reply = holdCreate(world);
  world.replies["local_inputs.withdraw"] = { ok: false, status: 409, reason: "already_delivered" };
  await field(page).fill("渡った文");
  await button(page, "送る").click();
  await button(page, "送信を取り消す").click();
  world.replies["local_inputs.list"] = listOf([messageOf(3, "渡った文", "claimed")]);
  reply({ ok: true, item: { input_id: CREATED } });
  await expect(page.locator(".nd-chat-dock").getByRole("alert")).toContainText("もう渡した後なので取り消せません");
  await expect(field(page)).toHaveValue("");
  await expect(sentRows(page)).toHaveCount(1);
});

test("送信中に Esc を押すと、書きかけがあってもボタンと同じく取り消し、文が欄へ戻る。両方のボタンが押せる", async ({ page }) => {
  const world = await openChat(page, "working", [messageOf(3, "送信中の文")]);
  takeWithdraw(world, "送信中の文");
  await field(page).fill("書きかけ");
  await expect(button(page, "送信を取り消す")).toBeEnabled();
  await expect(button(page, "送る")).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(field(page)).toHaveValue("書きかけ\n送信中の文");
  expect(called(world, "local_inputs.interrupt")).toEqual([]);
  await expect(button(page, "応答を止める")).toBeEnabled();
});

const IMAGE = { image_id: "img_01935b4e-7c2a-7d10-8f3e-00000000e301", type: "image/png", bytes: 1 };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const attached = (page: Page) => composer(page).getByRole("list", { name: "添えた画像" }).getByRole("listitem");

/** 画像の送り先を用意する。put は、送り先が画像を受けるまでの待ち */
async function useImages(page: Page, world: LocalWorld, put: () => Promise<void> = async () => {}): Promise<void> {
  const bucket = "https://amzn-s3-demo-bucket.s3.us-west-2.amazonaws.com/";
  await page.route(bucket, async (route) => {
    await put();
    await route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } });
  });
  world.replies["local_input_images.create"] = { ok: true, item: { images: [{ image_id: IMAGE.image_id, url: bucket, fields: [{ name: "key", value: "k-0" }], expires_at: new Date(Date.now() + 300_000).toISOString() }] } };
}

/** 画像を 1 枚添えて、文を送る */
async function attachAndSend(page: Page, text: string): Promise<void> {
  await composer(page).locator('input[type="file"]').setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: PNG });
  await expect(attached(page)).toHaveCount(1);
  await field(page).fill(text);
  await button(page, "送る").click();
  await expect(attached(page)).toHaveCount(0);
}

async function sendWithImage(page: Page, world: LocalWorld, text: string): Promise<void> {
  await useImages(page, world);
  takeWithdraw(world, text);
  await attachAndSend(page, text);
  await expect.poll(() => called(world, "local_inputs.create")).toHaveLength(1);
}

test("画像を添えた文を、作成の返事の前に取り消すと、画像も欄へ戻る", async ({ page }) => {
  const world = await openChat(page, "waiting");
  const reply = holdCreate(world);
  await sendWithImage(page, world, "この画像を見て");
  await button(page, "送信を取り消す").click();
  reply({ ok: true, item: { input_id: CREATED } });
  await expect(field(page)).toHaveValue("この画像を見て");
  await expect(attached(page)).toHaveCount(1);
  await expect(sentRows(page)).toHaveCount(0);
});

test("画像を送っている途中に取り消すと、送り終わるのを待たず、文を作らずに、文と画像を欄へ戻す", async ({ page }) => {
  const world = await openChat(page, "waiting");
  await useImages(page, world, () => new Promise(() => {}));
  await attachAndSend(page, "この画像を見て");
  await button(page, "送信を取り消す").click();
  await expect(field(page)).toHaveValue("この画像を見て");
  await expect(attached(page)).toHaveCount(1);
  await expect(button(page, "送る")).toBeEnabled();
  await expect(composer(page)).not.toContainText("画像を送れませんでした");
  expect(called(world, "local_inputs.create")).toEqual([]);
});

for (const listed of [false, true]) {
  test(`画像を添えた文を、作成の返事の後（一覧に${listed ? "出た後" : "出る前"}）に取り消すと、文だけが戻り、画像は戻らないことを出す`, async ({ page }) => {
    const world = await openChat(page, "working");
    world.replies["local_inputs.create"] = () => {
      if (listed) world.replies["local_inputs.list"] = listOf([{ ...messageOf(3, "この画像を見て"), images: [IMAGE] }]);
      return { ok: true, item: { input_id: CREATED } };
    };
    await sendWithImage(page, world, "この画像を見て");
    // 返事を受け取ると、ほかの操作もできるようになる
    await field(page).fill("書きかけ");
    await expect(button(page, "送る")).toBeEnabled();
    await button(page, "送信を取り消す").click();
    await expect(composer(page)).toContainText("画像は戻らないので、もう一度添えてください");
    await expect(field(page)).toHaveValue("書きかけ\nこの画像を見て");
    await expect(attached(page)).toHaveCount(0);
    await expect(sentRows(page)).toHaveCount(0);
  });
}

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
  const stopFor = (state: string) => ({ ...stopOf(state), message_id: CREATED });
  /** 待つ hook が渡した文が、会話ログに載った行 */
  const landedLine = () => {
    const content = `<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "x": （nd-factory のフロントから ops が送った）\n${TEXT}\n</system-reminder>`;
    return JSON.stringify({ type: "user", uuid: "u-sent", timestamp: new Date().toISOString(), origin: { kind: "task-notification" }, message: { role: "user", content } });
  };
  const openNew = async (page: Page, kind: string, inputs: readonly unknown[] = []) => {
    const world = await openChat(page, kind, inputs);
    world.machine = { ...world.machine!, input_cancel: true };
    await page.reload();
    await expect(page.locator("main .nd-chat-flow").first()).toContainText("発言 0");
    return world;
  };

  test("会話がまだ受け取っていない文を取り消すと、行が消え、文が書きかけの後ろへ 1 つだけ戻る", async ({ page }) => {
    const world = await openNew(page, "working", [messageIn("claimed")]);
    await field(page).fill("書きかけ");
    world.replies["local_inputs.interrupt"] = () => {
      world.replies["local_inputs.list"] = listOf([messageIn("claimed"), stopFor("pending")]);
      return { ok: true, item: { input_id: STOP_ID } };
    };
    await button(page, "送信を取り消す").click();
    await expect(note(page)).toContainText("送信を取り消しています");
    await expect(button(page, "送信を取り消す")).toBeDisabled();
    expect(called(world, "local_inputs.interrupt")).toMatchObject([{ message_id: CREATED }]);
    await expect(field(page)).toHaveValue("書きかけ");
    world.replies["local_inputs.list"] = listOf([messageIn("withdrawn"), stopFor("delivered")]);
    await expect(field(page)).toHaveValue(`書きかけ\n${TEXT}`);
    await expect(sentRows(page)).toHaveCount(0);
    // 応答は続いていて、続けて止められる
    await expect(button(page, "応答を止める")).toBeEnabled();
  });

  test("取り下げる前に PC が受け取っていたら、エラーを出さずに、続けて PC の側で取り消す", async ({ page }) => {
    const world = await openNew(page, "waiting", [messageIn("pending")]);
    world.replies["local_inputs.withdraw"] = { ok: false, status: 409, reason: "already_delivered" };
    world.replies["local_inputs.interrupt"] = () => {
      world.replies["local_inputs.list"] = listOf([messageIn("withdrawn"), stopFor("delivered")]);
      return { ok: true, item: { input_id: STOP_ID } };
    };
    await button(page, "送信を取り消す").click();
    await expect(field(page)).toHaveValue(TEXT);
    await expect(page.locator(".nd-chat-dock").getByRole("alert")).toHaveCount(0);
    expect(called(world, "local_inputs.interrupt")).toMatchObject([{ message_id: CREATED }]);
  });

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

  test("渡った後に止めると、文は会話に残り、直して送れるように書きかけの後ろへも写す", async ({ page }) => {
    const world = await openNew(page, "waiting", [messageIn("claimed")]);
    pushLines(world, [landedLine()]);
    world.replies["local_inputs.list"] = listOf([messageIn("delivered")]);
    world.replies["local_inputs.interrupt"] = () => {
      world.replies["local_inputs.list"] = listOf([messageIn("delivered"), stopFor("delivered")]);
      return { ok: true, item: { input_id: STOP_ID } };
    };
    await field(page).fill("書きかけ");
    await button(page, "応答を止める").click();
    await expect(field(page)).toHaveValue(`書きかけ\n${TEXT}`);
    await expect(note(page)).toContainText("応答を止めました");
    await expect(page.locator("main .nd-chat-flow").first()).toContainText(TEXT);
    await expect(button(page, "送る")).toBeEnabled();
  });

  test("Claude が読み、応答がもう終わっていたら、取り消したと出さずに応答が終わっていたことを出し、文を写さない。英語でも同じ", async ({ page }) => {
    const world = await openNew(page, "waiting", [messageIn("claimed")]);
    world.replies["local_inputs.interrupt"] = () => {
      world.replies["local_inputs.list"] = listOf([messageIn("delivered"), stopFor("failed")]);
      return { ok: true, item: { input_id: STOP_ID } };
    };
    await button(page, "送信を取り消す").click();
    await expect(note(page)).toContainText("応答は終わっていました");
    await expect(composer(page)).not.toContainText("送信を取り消しました");
    await expect(field(page)).toHaveValue("");
    world.replies["users.get"] = { ok: true, item: { ...SELF, locale: "en" } };
    await page.reload();
    await expect(note(page)).toContainText("the response had ended");
    await expect(composer(page)).not.toContainText("Sending cancelled");
  });

  test("受け取れない版の nd ランタイムでは、受け取った後の文に取り消すボタンを出さず、エラーも出さない", async ({ page }) => {
    const world = await openChat(page, "waiting", [messageIn("claimed")]);
    await expect(sentRows(page)).toContainText("送りました");
    await expect(page.locator(".nd-halt")).toHaveCount(0);
    await field(page).press("Escape");
    await expect(page.locator(".nd-chat-dock").getByRole("alert")).toHaveCount(0);
    expect(called(world, "local_inputs.interrupt")).toEqual([]);
  });
});
