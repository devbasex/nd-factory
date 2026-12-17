import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";
import { closePanel } from "./support/panel.ts";

// 会話の画面の読み方と入力（#618）。Enter での送信・変換中の Enter・補助パネルの開閉と読んでいた位置・下へ戻るボタン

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
  await expect(field(page)).toHaveAttribute("placeholder", /処理の後に届きます/);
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
  expect(sent(world)).toEqual([["one\ntwo\n\n日本語"]]);
});

test("補助パネルを開いても閉じても、会話の読んでいた位置が変わらない。ブラウザーの「戻る」でも閉じる", async ({ page }) => {
  await openChat(page, 20);
  // 途中まで戻って読む。長い応答の 2 つ目の段落を、読んでいる所にする
  const reading = flow(page).locator("article", { hasText: "応答 10 の段落です" }).locator(".nd-document > p").nth(1);
  const top = () => reading.evaluate((el) => el.getBoundingClientRect().top);
  // 画面の外の発言は高さを見積もりで置くので、落ち着くまで送り直す
  await expect
    .poll(async () => {
      await reading.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 200));
      await page.waitForTimeout(100);
      return Math.abs((await top()) - 200);
    })
    .toBeLessThan(2);
  const before = await top();
  const width = () => flow(page).evaluate((el) => el.getBoundingClientRect().width);
  const wide = await width();

  // 開くボタンは中身の Issue が置くので、画面の中の移動と同じ形で URL の値を変える
  await page.evaluate(() => {
    history.pushState({}, "", `${location.pathname}?panel=queue`);
    dispatchEvent(new PopStateEvent("popstate", { state: {} }));
  });
  const panel = page.getByRole("complementary", { name: "進捗" });
  await expect(panel).toBeVisible();
  await expect(panel).toBeFocused();
  await page.waitForTimeout(400);
  expect(Math.abs((await top()) - before)).toBeLessThan(2);
  if (page.viewportSize()!.width >= 1024) {
    expect(await width()).toBeLessThan(wide);
    await expect(reading).toBeVisible();
  } else {
    await expect(reading).toBeHidden();
  }
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);

  // 画面の外の発言は見積もりの高さで置かれ、中身が隣の発言に重なって見える。実際の高さで置いて測り、終わったら戻す
  const real = await page.addStyleTag({ content: ".nd-chat-flow > li { content-visibility: visible !important; }" });
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  await real.evaluate((style) => (style as Element).remove());

  await closePanel(page);
  await expect(panel).toHaveCount(0);
  await page.waitForTimeout(400);
  expect(Math.abs((await top()) - before)).toBeLessThan(2);

  await page.evaluate(() => {
    history.pushState({}, "", `${location.pathname}?panel=approval&id=apr_1`);
    dispatchEvent(new PopStateEvent("popstate", { state: {} }));
  });
  await expect(page.getByRole("complementary", { name: "承認資料" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("complementary", { name: "承認資料" })).toHaveCount(0);
  await page.waitForTimeout(400);
  expect(Math.abs((await top()) - before)).toBeLessThan(2);
});

test("途中を読みながら、見出しのボタンに触れても、文を書いても、会話が動かない", async ({ page }) => {
  await openChat(page, 20);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight / 2));
  await page.waitForTimeout(400);
  const place = () => page.evaluate(() => window.scrollY);
  const before = await place();
  // 見出しを上に留めない狭い幅では、見出しは会話と一緒に送られている
  if (page.viewportSize()!.width >= 640) {
    await page.getByRole("button", { name: "ターミナル" }).focus();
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
  await page.evaluate(() => window.scrollTo(0, 0));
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

test("見出しの「過去の会話」と「ターミナル」が、どの幅でも画面の中に開く", async ({ page }) => {
  const world = await openChat(page, 1);
  world.others.push(sessionRow({ session_id: "old-1", name: "acme-old", state: { kind: "ended", at: "2026-01-01T00:00:00.000Z" } }));
  const box = () => page.locator(".nd-local-actions .nd-menu-panel:visible").boundingBox();
  for (const [name, shown] of [["過去の会話", "acme-old"], ["ターミナル", "claude --resume organizer-1"]] as const) {
    await page.locator(".nd-local-actions").getByRole("button", { name }).click();
    await expect(page.locator(".nd-local-actions .nd-menu-panel:visible")).toContainText(shown);
    const at = (await box())!;
    expect(at.x).toBeGreaterThanOrEqual(0);
    expect(at.x + at.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(await fits(page)).toBe(true);
    await page.keyboard.press("Escape");
  }
});

for (const [locale, name, shown] of [
  ["ja", "ターミナル", "F8 を押すと"],
  ["en", "Terminal", "Press F8"],
] as const) {
  test(`セッションのコンテナの「ターミナル」は、シェルへの出方と戻り方を足しても、どの幅でも画面の中に開く（${locale}・#1071）`, async ({ page }) => {
    const container_id = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
    const world = newWorld({ session: sessionRow({ container_id }) });
    world.replies["users.get"] = { ok: true, item: { ...SELF, locale } };
    await serveLocal(page, world);
    await signIn(page, urlOf().replace("/c/dev-0/", `/c/${container_id}/`));
    const panel = page.locator(".nd-local-actions .nd-menu-panel:visible");
    await page.locator(".nd-local-actions").getByRole("button", { name }).click();
    await expect(panel).toContainText(shown);
    const at = (await panel.boundingBox())!;
    expect(at.x).toBeGreaterThanOrEqual(0);
    expect(at.x + at.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    // 説明文が、開いた枠の中からもはみ出さない
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await fits(page)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("terminal.png") });
  });
}

test("届いていない文に理由が出て、端末が回答を待っていれば、送った文が無くても上の帯の回答待ちに出る（#764）", async ({ page }) => {
  const pending = { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303", question_id: null, answers: ["現状は？"], state: "pending", created_at: new Date(Date.now() - 60_000).toISOString() };
  const world = await openChat(page, 1, [pending]);
  const delay = page.locator('.nd-composer [data-part="delay"]');
  await expect(delay).toContainText("Claude が応答中です");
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

test("渡した文は、会話に載るまで末尾に出て、載ると消える。同じ文をもう一度送ると、それが載るまで出る（#830）", async ({ page }) => {
  const at = (second: number) => `2026-01-02T00:01:${String(second).padStart(2, "0")}.000Z`;
  const deliveredAt = (n: number, second: number) => ({ input_id: `inp_01935b4e-7c2a-7d10-8f3e-00000000e83${n}`, question_id: null, answers: ["続けて"], state: "delivered", created_at: at(second) });
  // 待つ hook が渡した文の、会話ログの行
  const screenLine = (n: number, second: number) => {
    const content = '<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "x": （nd-factory の画面から送った）\n続けて\n</system-reminder>';
    return JSON.stringify({ type: "user", uuid: `s-${n}`, timestamp: at(second), origin: { kind: "task-notification" }, message: { role: "user", content } });
  };
  const tail = page.locator(".nd-sent-messages [data-message]");
  const inFlow = flow(page).getByText("続けて", { exact: true });
  const world = await openChat(page, 1, [deliveredAt(1, 1)]);
  await expect(tail).toContainText("PC の Claude Code へ渡しました");
  await expect(inFlow).toHaveCount(0);
  pushLines(world, [screenLine(1, 2)]);
  await expect(inFlow).toHaveCount(1);
  await expect(tail).toHaveCount(0);

  world.replies["local_inputs.list"] = listOf([deliveredAt(1, 1), deliveredAt(2, 3)]);
  await page.reload();
  await expect(inFlow).toHaveCount(1);
  await expect(tail).toContainText("PC の Claude Code へ渡しました");
  pushLines(world, [screenLine(2, 4)]);
  await expect(inFlow).toHaveCount(2);
  await expect(tail).toHaveCount(0);
});

// 欄のカーソルの位置（先頭からの文字数）
const caret = (page: Page) => field(page).evaluate((el: HTMLTextAreaElement) => el.selectionStart);

test("上下キーで送った文をたどり、書きかけの文へ戻る。読み直してもたどれる（#771）", async ({ page }) => {
  const queued = { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e304", question_id: null, answers: ["一行目\n二行目"], state: "pending", created_at: new Date().toISOString() };
  const world = await openChat(page, 2, [queued]);
  await expect(page.locator('.nd-dock-line[data-part="sent"]')).toBeVisible();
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
      await expect(page.locator('.nd-dock-line[data-part="sent"]')).toBeVisible();
      await expect(flow(page)).toContainText("発言 1");
    }
  }
  // 履歴の文を送ると、書きかけの文が戻る
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("書きかけ");
  expect(sent(world)).toEqual([["発言 1"]]);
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
  await expect(field(page)).toHaveAttribute("readonly", "");
  await page.keyboard.press("ArrowUp");
  await expect(field(page)).toHaveValue("draft");
  release();
  await expect(field(page)).toHaveValue("");
  expect(sent(world)).toEqual([["draft"]]);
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
  expect(sent(world)).toEqual([["one\ntwo"]]);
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
  expect(sent(world)).toEqual([["! git status"]]);
});
