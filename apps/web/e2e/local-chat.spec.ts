import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";
import { closePanel, paneled } from "./support/panel.ts";

// 会話のページの読み方と入力（#618）。Enter での送信・変換中の Enter・会話の横のパネルの開閉と読んでいた位置・下へ戻るボタン

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const flow = (page: Page) => page.locator("main .nd-chat-flow").first();
const field = (page: Page) => page.locator(".nd-composer textarea");
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

const assistantLine = (n: number): string => {
  const content = [
    { type: "text", text: `応答 ${n} の段落です。${"読みやすい幅で折り返す長い文です。".repeat(12)}\n\n\`\`\`ts\nconst answer = ${n};\n\`\`\`\n\n続きの段落です。${"もう少し長い文です。".repeat(12)}` },
    { type: "tool_use", id: `toolu_${n}`, name: "Bash", input: { command: `echo ${"long-argument-".repeat(20)}${n}` } },
  ];
  return JSON.stringify({ type: "assistant", uuid: `a-${n}`, timestamp: "2026-01-02T00:00:01.000Z", message: { id: `msg-${n}`, role: "assistant", model: "example-model", content } });
};

async function openChat(page: Page, turns: number, inputs: readonly unknown[] = []): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ state: { kind: "working", at: new Date().toISOString() } }) });
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } };
  world.replies["local_inputs.list"] = listOf(inputs);
  pushLines(world, Array.from({ length: turns }, (_, i) => [humanLine(i), assistantLine(i)]).flat());
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText(`応答 ${turns - 1} の段落です`);
  // 開いた直後は、末尾に付け続けている
  await page.waitForTimeout(400);
  return world;
}

const sent = (world: LocalWorld) => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item["answers"]);

test("Enter で 1 回だけ送り、Shift+Enter は改行にし、日本語の変換中の Enter では送らない", async ({ page }) => {
  const world = await openChat(page, 1);
  // スマートフォンの幅では、送るボタンの下に潜らない短い文にする（#1270）
  await expect(field(page)).toHaveAttribute("placeholder", page.viewportSize()!.width < 640 ? "返信（次の区切りで）" : /区切りで読まれます/);
  const before = (await field(page).boundingBox())!.height;
  await field(page).focus();
  await page.keyboard.type("one");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("two");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.press("Shift+Enter");
  expect(sent(world)).toEqual([]);
  expect((await field(page).boundingBox())!.height).toBeGreaterThan(before);

  // 変換の途中の Enter は、確定だけをする
  const ime = await page.context().newCDPSession(page);
  await ime.send("Input.imeSetComposition", { text: "にほんご", selectionStart: 4, selectionEnd: 4 });
  await field(page).evaluate((el) => {
    const composing = { key: "Enter", bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent("keydown", { ...composing, isComposing: true }));
    // Safari は、変換が終わった後に keyCode が 229 の keydown を届ける
    el.dispatchEvent(new KeyboardEvent("keydown", { ...composing, keyCode: 229 }));
  });
  await ime.send("Input.insertText", { text: "日本語" });
  expect(sent(world)).toEqual([]);
  await expect(field(page)).toHaveValue("one\ntwo\n\n日本語");

  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("");
  await expect.poll(() => sent(world)).toEqual([["one\ntwo\n\n日本語"]]);
});

test("会話の横のパネルを開いても閉じても、会話の読んでいた位置が変わらない。1 つずつ開く幅では、ブラウザーの「戻る」でも閉じる", async ({ page }) => {
  await openChat(page, 20);
  // 途中まで戻って読む。長い応答の 2 つ目の段落を、読んでいる所にする
  const reading = flow(page).locator("article", { hasText: "応答 10 の段落です" }).locator(".nd-document > p").nth(1);
  const top = () => reading.evaluate((el) => el.getBoundingClientRect().top);
  // 画像や開閉で高さが変わることがあるので、落ち着くまで送り直す
  await expect
    .poll(async () => {
      await reading.evaluate((el) => (document.querySelector(".nd-panels .nd-body") ?? window).scrollBy(0, el.getBoundingClientRect().top - 200));
      await page.waitForTimeout(100);
      return Math.abs((await top()) - 200);
    })
    .toBeLessThan(2);
  const before = await top();
  const width = () => flow(page).evaluate((el) => el.getBoundingClientRect().width);
  const wide = await width();

  // 開くボタンは中身の Issue が置くので、フロントの中の移動と同じ形（移動ごとの key つき）で URL の値を変える
  await page.evaluate(() => {
    history.pushState({ key: "queue" }, "", `${location.pathname}?panel=queue`);
    dispatchEvent(new PopStateEvent("popstate", { state: {} }));
  });
  const panel = page.getByRole("complementary", { name: "進捗" });
  await expect(panel).toBeVisible();
  await expect(panel).toBeFocused();
  // 2 列の形では、進捗は会話と同じ組のタブで、会話は文書から外れる。戻ったときの位置は、閉じた後に見る
  const tabbed = paneled(page.viewportSize()!) && page.viewportSize()!.width < 1024;
  if (tabbed) await expect(reading).toHaveCount(0);
  else {
    await page.waitForTimeout(400);
    expect(Math.abs((await top()) - before)).toBeLessThan(2);
    if (page.viewportSize()!.width >= 1024) {
      expect(await width()).toBeLessThan(wide);
      await expect(reading).toBeVisible();
    } else {
      await expect(reading).toBeHidden();
    }
  }
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);

  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);

  await closePanel(page);
  await expect(panel).toHaveCount(0);
  await page.waitForTimeout(400);
  expect(Math.abs((await top()) - before)).toBeLessThan(2);

  await page.evaluate(() => {
    history.pushState({ key: "approval" }, "", `${location.pathname}?panel=approval&id=apr_1`);
    dispatchEvent(new PopStateEvent("popstate", { state: {} }));
  });
  await expect(page.getByRole("complementary", { name: "承認資料" })).toBeVisible();
  await page.goBack();
  await expect(page).not.toHaveURL(/panel=/);
  // 会話の横にパネルが並ぶ幅では、「戻る」はフォーカスを会話へ戻すだけで、開いたパネルは見えたまま（panel-layout.md の「URL と戻る」）
  await expect(page.getByRole("complementary", { name: "承認資料" })).toHaveCount(page.viewportSize()!.width >= 1024 ? 1 : 0);
  await page.waitForTimeout(400);
  expect(Math.abs((await top()) - before)).toBeLessThan(2);
});

test("途中を読みながら、見出しのボタンに触れても、文を書いても、会話が動かない", async ({ page }) => {
  await openChat(page, 20);
  await page.evaluate(() => (document.querySelector(".nd-panels .nd-body") ?? window).scrollTo(0, (document.querySelector(".nd-panels .nd-body") ?? document.documentElement).scrollHeight / 2));
  await page.waitForTimeout(400);
  const place = () => page.evaluate(() => (document.querySelector(".nd-panels .nd-body")?.scrollTop ?? window.scrollY));
  const before = await place();
  // 見出しを上に留めない狭い幅では、見出しは会話と一緒に送られている
  if (page.viewportSize()!.width >= 640) {
    await page.locator(".nd-local-actions").getByRole("button", { name: "操作" }).focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
  }
  await field(page).focus();
  await page.keyboard.type("one");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("two");
  expect(Math.abs((await place()) - before)).toBeLessThan(2);
});

test("離れて読んでいる間だけ下へ戻るボタンを出し、押すと末尾が入力欄に隠れずに見える。ツールの実行は 1 行で、押すと開く", async ({ page }) => {
  await openChat(page, 12);
  const down = page.getByRole("button", { name: "最新の発言へ" });
  const atEnd = () =>
    page.evaluate(() => {
      const dock = document.querySelector(".nd-chat-dock")!.getBoundingClientRect();
      const end = document.querySelector(".nd-chat-flow")!.getBoundingClientRect();
      return dock.bottom <= innerHeight && end.bottom <= dock.top + 1;
    });
  await expect.poll(atEnd).toBe(true);
  await expect(down).toHaveCount(0);
  await page.evaluate(() => (document.querySelector(".nd-panels .nd-body") ?? window).scrollTo(0, 0));
  await expect(down).toBeVisible();
  await down.click();
  await expect.poll(atEnd).toBe(true);
  await expect(down).toHaveCount(0);

  const group = flow(page).locator('[data-tool="group"]').last();
  expect((await group.boundingBox())!.height).toBeLessThanOrEqual(48);
  await expect(group).toContainText("実行中");
  await group.getByRole("button", { name: "ツールの実行 1 件（Bash 1）" }).click();
  const tool = group.locator('[data-tool="Bash"]');
  expect((await tool.boundingBox())!.height).toBeLessThanOrEqual(48);
  await tool.getByRole("button").first().click();
  await expect(tool.locator(".nd-code")).toContainText("long-argument-");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
});

// 画面の高さより短い返事。末尾に付いていれば、なめらかに送る距離に収まる
const shortReply = (n: number): string =>
  JSON.stringify({ type: "assistant", uuid: `r-${n}`, timestamp: "2026-01-02T00:00:02.000Z", message: { id: `msg-r-${n}`, role: "assistant", model: "example-model", content: [{ type: "text", text: `返事 ${n} です。${"続きの文です。".repeat(8)}` }] } });

// 描画のフレームごとに、ページのスクロールの位置を残す
const recordScroll = (page: Page) =>
  page.evaluate(() => {
    const ys: number[] = [];
    (window as unknown as { ys: number[] }).ys = ys;
    const step = () => {
      ys.push((document.querySelector(".nd-panels .nd-body")?.scrollTop ?? window.scrollY));
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
const recorded = (page: Page) => page.evaluate(() => (window as unknown as { ys: number[] }).ys);

test("末尾に付いている間に返事が届くと、一気に飛ばずに数フレームかけて末尾へ進み、末尾に付いたままになる（#1144）", async ({ page }) => {
  const world = await openChat(page, 30);
  const atEnd = () =>
    page.evaluate(() => {
      const dock = document.querySelector(".nd-chat-dock")!.getBoundingClientRect();
      const end = document.querySelector(".nd-chat-flow")!.getBoundingClientRect();
      return Math.abs(end.bottom - dock.top) <= 48;
    });
  await expect.poll(atEnd).toBe(true);
  await recordScroll(page);
  pushLines(world, [shortReply(1)]);
  await expect(flow(page)).toContainText("返事 1 です");
  await expect.poll(atEnd).toBe(true);
  await page.waitForTimeout(300);
  const ys = await recorded(page);
  const steps = ys.slice(1).map((y, i) => y - ys[i]!).filter((d) => d !== 0);
  const total = ys.at(-1)! - ys[0]!;
  expect(total).toBeGreaterThan(0);
  // 末尾へ戻る向きだけに進み、1 フレームで進んだのは全体の一部
  expect(steps.every((d) => d > 0)).toBe(true);
  expect(steps.length).toBeGreaterThanOrEqual(3);
  expect(Math.max(...steps)).toBeLessThan(total);
  await expect(page.getByRole("button", { name: "最新の発言へ" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /新しい発言/ })).toHaveCount(0);
});

test("末尾から離れて読んでいる間は、返事が届いても位置が動かず、届いた数を出す（#1144）", async ({ page }) => {
  const world = await openChat(page, 30);
  await page.evaluate(() => (document.querySelector(".nd-panels .nd-body") ?? window).scrollTo(0, (document.querySelector(".nd-panels .nd-body") ?? document.documentElement).scrollHeight / 2));
  await page.waitForTimeout(400);
  const before = await page.evaluate(() => (document.querySelector(".nd-panels .nd-body")?.scrollTop ?? window.scrollY));
  pushLines(world, [shortReply(1)]);
  await expect(page.getByRole("button", { name: "新しい発言 1 件" })).toBeVisible();
  await page.waitForTimeout(300);
  expect(Math.abs((await page.evaluate(() => (document.querySelector(".nd-panels .nd-body")?.scrollTop ?? window.scrollY))) - before)).toBeLessThan(2);
});

test("見出しの「⋯」が、どの幅でも画面の中に開き、表示の切り替えを出す。ターミナルのコマンドはダイアログに出す（#1197・#1496）", async ({ page }) => {
  await openChat(page, 1);
  const panel = page.locator(".nd-local-actions .nd-menu-panel:visible");
  await page.locator(".nd-local-actions").getByRole("button", { name: "操作" }).click();
  await expect(panel).toContainText("内部の行と思考を表示");
  const at = (await panel.boundingBox())!;
  expect(at.x).toBeGreaterThanOrEqual(0);
  expect(at.x + at.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await fits(page)).toBe(true);
  await panel.getByRole("button", { name: "ターミナルに接続" }).click();
  await expect(panel).toHaveCount(0);
  const dialog = page.getByRole("dialog", { name: "ターミナルに接続" });
  await expect(dialog).toContainText("claude --resume organizer-1");
  await expect(dialog).toContainText("この会話の作業フォルダーで次のコマンドを実行すると、会話を続けられます");
  await dialog.getByRole("button", { name: "閉じる" }).click();
  await expect(page.locator(".nd-local-actions").getByRole("button", { name: "操作" })).toBeFocused();
});

for (const [locale, menu, name, shown, shellHeading, attachHeading, copyShell, copyAttach] of [
  ["ja", "操作", "ターミナルに接続", ["F8 を押すと", "会話に戻るときは", "接続を切ります", "Shift", "会話とは別に", "渡したシークレット"], "シェルを開く", "会話に入る", "シェルを開くコマンドをコピー", "会話に入るコマンドをコピー"],
  ["en", "Actions", "Connect to the terminal", ["Press F8", "To return to the conversation", "To disconnect", "Shift", "separate from the conversation", "secrets you gave"], "Open a shell", "Enter the conversation", "Copy the command to open a shell", "Copy the command to enter the conversation"],
] as const) {
  test(`セッションのコンテナの「ターミナルに接続」は、シェルを開くコマンドと会話に入るコマンドを別々のコピーで、どの幅でも画面の中のダイアログに出す（${locale}・#1071・#1496・#1518）`, async ({ page }) => {
    const container_id = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
    const container = {
      machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e201", session_id: container_id, project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000b001", repository: "acme/web", branch: "main", name: null, state: "running", step: null, problem: null,
      unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z",
    };
    const world = newWorld({ session: sessionRow({ container_id, place: { name: "web" } }), replies: { "session_containers.list": listOf([container]) } });
    world.replies["users.get"] = { ok: true, item: { ...SELF, locale } };
    await serveLocal(page, world);
    await signIn(page, urlOf().replace("/c/dev-0/", `/c/${container_id}/`));
    const panel = page.locator(".nd-local-actions .nd-menu-panel:visible");
    await page.locator(".nd-local-actions").getByRole("button", { name: menu }).click();
    await panel.getByRole("button", { name }).click();
    const dialog = page.getByRole("dialog", { name });
    const shell = `docker exec -it -e TERM=xterm-256color -w /work/web nd-${container_id} bash`;
    const attach = `docker exec -it -e TERM=xterm-256color nd-${container_id} tmux -L ndf-lanes attach -t session`;
    await expect(dialog.getByRole("heading", { level: 3 })).toHaveText([shellHeading, attachHeading]);
    await expect(dialog.locator("pre")).toHaveText([shell, attach]);
    for (const text of shown) await expect(dialog).toContainText(text);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await dialog.getByRole("button", { name: copyShell }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(shell);
    await dialog.getByRole("button", { name: copyAttach }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(attach);
    const at = (await dialog.boundingBox())!;
    expect(at.x).toBeGreaterThanOrEqual(0);
    expect(at.x + at.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    // 説明文が、開いた枠の中からもはみ出さない
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await fits(page)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("terminal.png") });
  });
}

test("届いていない文に理由が出て、端末が回答を待っていれば、送った文が無くても上の帯の回答待ちに出る（#764）", async ({ page }) => {
  const pending = { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303", question_id: null, answers: ["現状は？"], state: "pending", created_at: new Date(Date.now() - 60_000).toISOString() };
  const world = await openChat(page, 1, [pending]);
  // 理由は、会話の末尾の送った文の行に、小さな注記で出す（#1044）
  const delay = page.locator('[data-part="sent-state"] .nd-note');
  await expect(delay).toContainText("Claude が読むのは、次のツールの切れ目か応答の終わりです");
  world.session = sessionRow({ state: { kind: "waiting", at: new Date().toISOString(), terminal_waiting: true } });
  await expect(delay).toContainText("Claude Code が確認の画面で止まっているため、まだ届いていません");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  world.machine = { ...world.machine, state: "offline" };
  await expect(delay).toContainText("PC がオフラインです");
  world.machine = { ...world.machine, state: "online" };
  world.replies["local_inputs.list"] = listOf([]);
  await expect(delay).toHaveCount(0);
  await expect(page.locator(".nd-queue-band")).toHaveText("回答待ち 1");
});

// フロントから送った文が、会話ログに載った行（待つ hook が渡した形）
const screenLine = (id: string, text: string, at: string) => {
  const content = `<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "x": （nd-factory のフロントから送った）\n${text}\n</system-reminder>`;
  return JSON.stringify({ type: "user", uuid: `s-${id}`, timestamp: at, origin: { kind: "task-notification" }, message: { role: "user", content } });
};
// 送った文の行（流れの li）
const sentRows = (page: Page) => flow(page).locator("li").filter({ has: page.locator('[data-part="sent-state"]') });

test("押した直後に欄が空になり、末尾に送った文の行が出る。会話に渡った後も同じ行のまま状態だけ変わり、二重に出ない（#1044）", async ({ page }) => {
  const world = await openChat(page, 1);
  const inputId = "inp_01935b4e-7c2a-7d10-8f3e-00000000e303";
  // 作成の返事を止めて、押した直後のページを見る
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/v1/local_inputs/create", async (route) => {
    await held;
    await route.fallback();
  });
  await field(page).fill("テストも足して");
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("");
  await expect(sentRows(page)).toHaveCount(1);
  await expect(flow(page).locator("li").last()).toContainText("テストも足して");
  await expect(sentRows(page)).toContainText("送信中");
  // 同じ要素のままかを、印を付けて見る
  await sentRows(page).evaluate((el) => el.setAttribute("data-probe", "1"));
  // 一覧は、作成を受けた後だけ文を返す
  let state = "pending";
  const createdAt = new Date().toISOString();
  Object.defineProperty(world.replies, "local_inputs.list", {
    enumerable: true,
    get: () => listOf(sent(world).length === 0 ? [] : [{ input_id: inputId, question_id: null, answers: ["テストも足して"], state, created_at: createdAt }]),
  });
  release();
  await expect.poll(() => sent(world)).toEqual([["テストも足して"]]);
  await expect(sentRows(page)).toContainText("送信中");
  // 送るたびの知らせは出さない
  await expect(page.locator(".nd-composer")).not.toContainText("メッセージを送信しました");
  state = "claimed";
  await expect(sentRows(page)).toContainText("送りました");
  state = "delivered";
  await expect(sentRows(page)).toContainText("Claude が読みました");
  pushLines(world, [screenLine("1", "テストも足して", new Date().toISOString())]);
  await expect(flow(page).locator('.nd-unit[data-kind="human"]').filter({ hasText: "テストも足して" })).toHaveCount(1);
  await expect(flow(page).locator("li").last()).toHaveAttribute("data-probe", "1");
  await expect(sentRows(page)).toHaveCount(1);
  await expect(sentRows(page)).toContainText("Claude が読みました");
  await expect(flow(page).getByText("テストも足して", { exact: true })).toHaveCount(1);
});

test("「送りました」の間に会話の発言が届くと、同じ行のまま発言の位置で印だけ変わり、二重に出ない（#1198）", async ({ page }) => {
  const world = await openChat(page, 1);
  const text = ">該当は 2 件です。どこかで修正してる？";
  const createdAt = new Date().toISOString();
  Object.defineProperty(world.replies, "local_inputs.list", {
    enumerable: true,
    get: () => listOf(sent(world).length === 0 ? [] : [{ input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303", question_id: null, answers: [text], state: "claimed", created_at: createdAt }]),
  });
  await field(page).fill(text);
  await page.keyboard.press("Enter");
  await expect(sentRows(page)).toContainText("送りました");
  await sentRows(page).evaluate((el) => el.setAttribute("data-probe", "1"));
  // PC が載ったと確かめる前に、フロントが会話ログの行を読む
  pushLines(world, [screenLine("1", `${text}\n`, new Date().toISOString())]);
  // 会話ログの行がフロントに届いた（元の行を開ける）のを待ってから数える。末尾の行が残っていると、同じ文の吹き出しが 2 つになる
  const rows = flow(page).locator("li").filter({ hasText: text });
  await expect(rows.getByRole("button", { name: "元の行を表示" })).toHaveCount(1);
  await expect(rows).toHaveCount(1);
  await expect(flow(page).locator("li").last()).toHaveAttribute("data-probe", "1");
  await expect(sentRows(page)).toContainText("Claude が読みました");
});

test("5 回続けて送り、「送りました」の間に会話の発言が届く回があっても、吹き出しはどれも 1 つずつ出る（#1198）", async ({ page }) => {
  const world = await openChat(page, 1);
  const idOf = (n: number) => `inp_01935b4e-7c2a-7d10-8f3e-00000000e41${n}`;
  const textOf = (n: number) => `${n} 回目に送った文です`;
  // 作成を受けた順に、文の行を足す。状態は回ごとに変える
  const rows: { input_id: string; question_id: null; answers: string[]; state: string; created_at: string }[] = [];
  Object.defineProperty(world.replies, "local_inputs.create", { enumerable: true, get: () => ({ ok: true, item: { input_id: idOf(sent(world).length) } }) });
  Object.defineProperty(world.replies, "local_inputs.list", {
    enumerable: true,
    get: () => {
      for (let n = rows.length + 1; n <= sent(world).length; n += 1) {
        rows.push({ input_id: idOf(n), question_id: null, answers: [textOf(n)], state: "claimed", created_at: new Date().toISOString() });
      }
      return listOf(rows);
    },
  });
  const bubbles = (n: number) => flow(page).locator("li").filter({ hasText: textOf(n) });
  for (let n = 1; n <= 5; n += 1) {
    await field(page).fill(textOf(n));
    await page.keyboard.press("Enter");
    await expect(bubbles(n).locator('[data-part="sent-state"]')).toContainText("送りました");
    const row = () => rows.find((r) => r.input_id === idOf(n))!;
    // 奇数の回は「送りました」の間に発言が届き、偶数の回は読んだと分かってから届く
    if (n % 2 === 0) {
      row().state = "delivered";
      await expect(bubbles(n).locator('[data-part="sent-state"]')).toContainText("Claude が読みました");
    }
    pushLines(world, [screenLine(`5-${n}`, `${textOf(n)}\n`, new Date().toISOString())]);
    // 発言がフロントに届いた時点で数える。奇数の回は、まだ「送りました」のまま
    await expect(bubbles(n).getByRole("button", { name: "元の行を表示" })).toHaveCount(1);
    await expect(bubbles(n)).toHaveCount(1);
    row().state = "delivered";
    await expect(bubbles(n).locator('[data-part="sent-state"]')).toContainText("Claude が読みました");
  }
  for (let n = 1; n <= 5; n += 1) await expect(bubbles(n)).toHaveCount(1);
  await expect(sentRows(page)).toHaveCount(5);
});

// Stop hook の差し戻しで受け取った文の行。Claude Code は文の後ろに空の行を挟んで閉じる（#1272 の会話ログの形）
const returnedLine = (id: string, text: string, at: string) => screenLine(id, `${text}\n`, at);
const replyAt = (n: number, at: string): string =>
  JSON.stringify({ type: "assistant", uuid: `t-${n}`, timestamp: at, message: { id: `msg-t-${n}`, role: "assistant", model: "example-model", content: [{ type: "text", text: `答え ${n} です。` }] } });
const later = (base: number, seconds: number) => new Date(base + seconds * 1000).toISOString();
// 流れの行の文を、上から順に、送った文の吹き出しと答えだけ拾う
const flowOrder = (page: Page, words: readonly string[]) =>
  flow(page)
    .locator(":scope > li")
    .evaluateAll((items, words) => items.flatMap((li) => words.filter((word) => li.textContent?.includes(word))), words);

test("Stop hook の差し戻しで受け取った文は、画像つきでも画像無しでも、受け取った位置に吹き出しが並び、答えはその下に出る（#1272）", async ({ page }) => {
  const base = Date.now() - 60_000;
  const imageId = "inp_01935b4e-7c2a-7d10-8f3e-00000000e502";
  const image = { image_id: "img_01935b4e-7c2a-7d10-8f3e-00000000e503", type: "image/png", bytes: 2048, sha256: "0".repeat(64) };
  const inputs = [
    { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e501", question_id: null, answers: ["画像の無い文です"], state: "delivered", created_at: later(base, 0) },
    { input_id: imageId, question_id: null, answers: ["画像を添えた文です"], images: [image], state: "delivered", created_at: later(base, 10) },
  ];
  const world = await openChat(page, 1, inputs);
  pushLines(world, [
    returnedLine("plain", "画像の無い文です", later(base, 1)),
    replyAt(1, later(base, 2)),
    returnedLine("image", `画像を添えた文です\n[画像 1] /nd-relay/images/${imageId}/1.png`, later(base, 11)),
    replyAt(2, later(base, 12)),
  ]);
  const words = ["画像の無い文です", "答え 1 です", "画像を添えた文です", "答え 2 です"];
  await expect.poll(() => flowOrder(page, words)).toEqual(words);
  await expect(flow(page).locator("li").last()).toContainText("答え 2 です");
  await expect(sentRows(page)).toHaveCount(2);
  await expect(sentRows(page).last()).toContainText("画像 1");
  await expect(flow(page).getByText("/nd-relay/images/")).toHaveCount(0);
});

test("読んだ文を会話ログの発言に当てられなくても、吹き出しを後の答えより下に置かず、送った時刻の位置に出す（#1272）", async ({ page }) => {
  const base = Date.now() - 60_000;
  const input = { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e511", question_id: null, answers: ["会話ログに見つからない文です"], state: "delivered", created_at: later(base, 0) };
  const world = await openChat(page, 1, [input]);
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.text().includes("当てられず")) warnings.push(message.text());
  });
  pushLines(world, [replyAt(1, later(base, 2))]);
  const words = ["会話ログに見つからない文です", "答え 1 です"];
  await expect.poll(() => flowOrder(page, words)).toEqual(words);
  await expect(flow(page).locator("li").last()).toContainText("答え 1 です");
  await expect(sentRows(page)).toContainText("Claude が読みました");
  await expect.poll(() => warnings.length).toBe(1);
  expect(warnings[0]).toContain(input.input_id);
  expect(warnings[0]).not.toContain("会話ログに見つからない文です");
});

test("送れなかったときは、欄に文が戻り、理由が出る（#1044）", async ({ page }) => {
  const world = await openChat(page, 1);
  world.replies["local_inputs.create"] = { ok: false, status: 409, reason: "question_closed" };
  await field(page).fill("届かない文");
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("届かない文");
  await expect(page.locator('.nd-dock-line[data-part="note"][role="alert"]')).not.toBeEmpty();
  await expect(sentRows(page)).toHaveCount(0);
});

test("読んだ文は、開き直しても会話の発言に印を付けて 1 つだけ出る。同じ文をもう一度送ると、それが載るまで末尾に出る（#830・#1044）", async ({ page }) => {
  const at = (second: number) => `2026-01-02T00:01:${String(second).padStart(2, "0")}.000Z`;
  const deliveredAt = (n: number, second: number) => ({ input_id: `inp_01935b4e-7c2a-7d10-8f3e-00000000e83${n}`, question_id: null, answers: ["続けて"], state: "delivered", created_at: at(second) });
  const inFlow = flow(page).getByText("続けて", { exact: true });
  const world = await openChat(page, 1, [deliveredAt(1, 1)]);
  await expect(sentRows(page)).toContainText("Claude が読みました");
  await expect(inFlow).toHaveCount(1);
  pushLines(world, [screenLine("1", "続けて", at(2))]);
  await expect(flow(page).locator('.nd-unit[data-kind="human"]').filter({ hasText: "続けて" })).toHaveCount(1);
  await expect(inFlow).toHaveCount(1);

  world.replies["local_inputs.list"] = listOf([deliveredAt(1, 1), deliveredAt(2, 3)]);
  await page.reload();
  await expect(inFlow).toHaveCount(2);
  await expect(sentRows(page)).toHaveCount(2);
  pushLines(world, [screenLine("2", "続けて", at(4))]);
  await expect(flow(page).locator('.nd-unit[data-kind="human"]').filter({ hasText: "続けて" })).toHaveCount(2);
  await expect(inFlow).toHaveCount(2);
});

// 欄のカーソルの位置（先頭からの文字数）
const caret = (page: Page) => field(page).evaluate((el: HTMLTextAreaElement) => el.selectionStart);

test("上下キーで送った文をたどり、書きかけの文へ戻る。読み直してもたどれる（#771）", async ({ page }) => {
  const queued = { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e304", question_id: null, answers: ["一行目\n二行目"], state: "pending", created_at: new Date().toISOString() };
  const world = await openChat(page, 2, [queued]);
  await expect(sentRows(page)).toBeVisible();
  for (let round = 0; round < 2; round += 1) {
    await field(page).fill("書きかけ");
    for (const shown of ["一行目\n二行目", "発言 1", "発言 0", "発言 0"]) {
      await page.keyboard.press("ArrowUp");
      await expect(field(page)).toHaveValue(shown);
    }
    await page.keyboard.press("ArrowDown");
    await expect(field(page)).toHaveValue("発言 1");
    await page.keyboard.type(" を直す");
    await page.keyboard.press("ArrowDown");
    await expect(field(page)).toHaveValue("一行目\n二行目");
    await page.keyboard.press("ArrowDown");
    await expect(field(page)).toHaveValue("書きかけ");
    await page.keyboard.press("ArrowDown");
    await expect(field(page)).toHaveValue("書きかけ");
    // 直した文は、元の文を変えていない
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect(field(page)).toHaveValue("発言 1");
    if (round === 0) {
      await page.reload();
      await expect(sentRows(page)).toBeVisible();
      await expect(flow(page)).toContainText("発言 1");
    }
  }
  // 履歴の文を送ると、書きかけの文が戻る
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("書きかけ");
  await expect.poll(() => sent(world)).toEqual([["発言 1"]]);
});

test("複数行の文と折り返した文の途中・変換中・修飾キーつき・送信中の上下キーは、履歴を動かさない（#771）", async ({ page }) => {
  const world = await openChat(page, 1);
  // 改行の行。空の行も 1 行と数える
  await field(page).fill("one\n\nthree");
  await page.keyboard.press("ArrowDown");
  for (const row of [4, 0]) {
    await page.keyboard.press("ArrowUp");
    await expect(field(page)).toHaveValue("one\n\nthree");
    if (row === 4) expect(await caret(page)).toBe(4);
    else expect(await caret(page)).toBeLessThan(4);
  }
  await page.keyboard.press("ArrowUp");
  await expect(field(page)).toHaveValue("発言 0");
  await page.keyboard.press("ArrowDown");
  await expect(field(page)).toHaveValue("one\n\nthree");

  // 折り返した行。改行は無いが、上の行へ動くだけ
  const long = "折り返す長い文です。".repeat(14);
  await field(page).fill(long);
  await page.keyboard.press("ArrowUp");
  await expect(field(page)).toHaveValue(long);
  expect(await caret(page)).toBeLessThan(long.length);
  for (let i = 0; i < 20 && (await field(page).inputValue()) === long; i += 1) await page.keyboard.press("ArrowUp");
  await expect(field(page)).toHaveValue("発言 0");
  await page.keyboard.press("ArrowDown");
  await expect(field(page)).toHaveValue(long);

  await field(page).fill("draft");
  for (const key of ["Shift+ArrowUp", "Alt+ArrowUp", "Control+ArrowUp", "Meta+ArrowUp"]) {
    await page.keyboard.press(key);
    await expect(field(page)).toHaveValue("draft");
  }
  await field(page).fill("draft");
  await field(page).evaluate((el) => {
    const composing = { key: "ArrowUp", bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent("keydown", { ...composing, isComposing: true }));
    el.dispatchEvent(new KeyboardEvent("keydown", { ...composing, keyCode: 229 }));
  });
  await expect(field(page)).toHaveValue("draft");

  // 送っている間
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("https://api.example.com/**", async (route) => {
    if (route.request().method() === "POST" && (route.request().postData() ?? "").includes("draft")) await held;
    await route.fallback();
  });
  await page.keyboard.press("Enter");
  // 押した時点で欄を空にし、送っている間も書ける。上下キーで履歴は動かさない（#1044）
  await expect(field(page)).toHaveValue("");
  await expect(field(page)).not.toHaveAttribute("readonly");
  await page.keyboard.press("ArrowUp");
  await expect(field(page)).toHaveValue("");
  release();
  await expect.poll(() => sent(world)).toEqual([["draft"]]);
  await expect(field(page)).toHaveValue("");
});

test("Alt+Enter でもカーソルの位置に改行が入り、元に戻せる（#771）", async ({ page }) => {
  const world = await openChat(page, 1);
  await field(page).focus();
  await page.keyboard.type("onetwo");
  for (let i = 0; i < 3; i += 1) await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Alt+Enter");
  await expect(field(page)).toHaveValue("one\ntwo");
  expect(await caret(page)).toBe(4);
  await page.keyboard.press("Control+z");
  await expect(field(page)).toHaveValue("onetwo");
  await page.keyboard.press("Alt+Enter");
  expect(sent(world)).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("");
  await expect.poll(() => sent(world)).toEqual([["one\ntwo"]]);
});

test("空の案内を出しても欄と案内が崩れず、自動で消える（#771）", async ({ page }) => {
  await openChat(page, 1);
  const alert = page.locator(".nd-composer").getByRole("alert");
  const inView = async () => {
    for (const part of [page.locator(".nd-composer-box"), page.locator(".nd-chat-dock")]) {
      const at = (await part.boundingBox())!;
      expect(at.x).toBeGreaterThanOrEqual(0);
      expect(at.x + at.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      expect(at.y + at.height).toBeLessThanOrEqual(page.viewportSize()!.height);
    }
    expect(await fits(page)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
  };
  await inView();
  await field(page).focus();
  await page.keyboard.press("Enter");
  await expect(alert).toHaveText("メッセージを入力してください");
  await inView();
  await page.screenshot({ path: test.info().outputPath("required.png") });
  await expect(alert).toHaveCount(0, { timeout: 8_000 });
  await inView();
});

test("! で始まる文にだけ、コマンドとして実行されないと欄の上の 1 行に出す。送ることは止めない（#782）", async ({ page }) => {
  const world = await openChat(page, 1);
  const note = page.locator(".nd-composer [data-part='not-command']");
  for (const text of ["直して! お願い", "1 行目\n! git status", "/clear"]) {
    await field(page).fill(text);
    await expect(note).toHaveCount(0);
  }
  await field(page).fill("! git status");
  await expect(note).toHaveText("コマンドとしては実行されません。Claude に頼む文として送ります");
  const [box, at] = [(await page.locator(".nd-composer-box").boundingBox())!, (await note.boundingBox())!];
  expect(at.y).toBeLessThan(box.y);
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("not-command.png") });
  await field(page).press("Enter");
  await expect(field(page)).toHaveValue("");
  await expect(note).toHaveCount(0);
  await expect.poll(() => sent(world)).toEqual([["! git status"]]);
});
