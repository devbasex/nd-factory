import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { closePanel, materialPanel, paneled } from "./support/panel.ts";

// 会話のページの読み方と入力（#618）。本物のブラウザーの入力・スクロール・字の位置でしか分からないことだけを見る。
// 送った文の行の状態・届かない理由・送れなかったときの戻し方・入力欄のほかのキーは、単体テスト（local-session・sent-rows・message-composer-keys）が見る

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

async function openChat(page: Page, turns: number): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ state: { kind: "working", at: new Date().toISOString() } }) });
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } };
  world.replies["local_inputs.list"] = listOf([]);
  pushLines(world, Array.from({ length: turns }, (_, i) => [humanLine(i), assistantLine(i)]).flat());
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText(`応答 ${turns - 1} の段落です`);
  // 開いた直後は、末尾に付け続けている
  await page.waitForTimeout(400);
  return world;
}

const sent = (world: LocalWorld) => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item["answers"]);

test("役のアイコンは AI の発言の本文の上に重ならずに出て、本文の幅は出さないときと同じ（#1963）", async ({ page }) => {
  await openChat(page, 2);
  const speaker = flow(page).locator(".nd-speaker").last();
  await expect(speaker).toHaveText("オーガナイザー");
  const bodies = () =>
    flow(page)
      .locator('.nd-unit[data-kind="assistant"] > .nd-unit-body')
      .evaluateAll((all) => all.map((body) => [body.getBoundingClientRect().left, body.getBoundingClientRect().width]));
  const boxes = await speaker.evaluate((line) => {
    const [icon, name, body] = [line.querySelector(".nd-role-icon")!, line.lastElementChild!, line.parentElement!.querySelector(".nd-unit-body")!].map((el) => el.getBoundingClientRect());
    return { iconToName: name!.left - icon!.right, lineToBody: body!.top - icon!.bottom };
  });
  expect(boxes.iconToName).toBeGreaterThan(0);
  expect(boxes.lineToBody).toBeGreaterThanOrEqual(0);
  const shown = await bodies();
  expect(shown.length).toBeGreaterThan(0);
  await flow(page).evaluate((list) => {
    for (const line of list.querySelectorAll<HTMLElement>(".nd-speaker")) line.style.display = "none";
  });
  expect(await bodies()).toEqual(shown);
});

test("Enter で 1 回だけ送り、Shift+Enter と Alt+Enter は改行にし、日本語の変換中の Enter では送らない", async ({ page }) => {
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

  // Alt+Enter の改行は、打ったのと同じく元に戻せる（#771）
  await page.keyboard.press("Alt+Enter");
  await expect(field(page)).toHaveValue("one\ntwo\n\n日本語\n");
  await page.keyboard.press("Control+z");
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
  await expect(materialPanel(page, "承認資料")).toBeVisible();
  await page.goBack();
  await expect(page).not.toHaveURL(/panel=/);
  // 承認資料は会話と同じペインに開くので、「戻る」で会話が選ばれ、資料は後ろに隠れる（panel-layout.md の「URL と戻る」）
  await expect(materialPanel(page, "承認資料")).toHaveCount(0);
  await page.waitForTimeout(400);
  expect(Math.abs((await top()) - before)).toBeLessThan(2);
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
  test.skip(page.viewportSize()!.width < 1024, "送り方は幅で変わらない");
  const world = await openChat(page, 20);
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

// 欄のカーソルの位置（先頭からの文字数）
const caret = (page: Page) => field(page).evaluate((el: HTMLTextAreaElement) => el.selectionStart);

test("離れて読んでいる間は、文を書いても返事が届いても位置が動かない。届いた数を出し、押すと末尾が入力欄に隠れずに見える（#1144）", async ({ page }) => {
  test.skip(page.viewportSize()!.width === 768, "会話のパネルの中で送るので、desktop と同じになる");
  const world = await openChat(page, 20);
  await page.evaluate(() => (document.querySelector(".nd-panels .nd-body") ?? window).scrollTo(0, (document.querySelector(".nd-panels .nd-body") ?? document.documentElement).scrollHeight / 2));
  await page.waitForTimeout(400);
  const place = () => page.evaluate(() => document.querySelector(".nd-panels .nd-body")?.scrollTop ?? window.scrollY);
  const before = await place();
  await field(page).focus();
  await page.keyboard.type("one");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("two");
  pushLines(world, [shortReply(1)]);
  const down = page.getByRole("button", { name: "新しい発言 1 件" });
  await expect(down).toBeVisible();
  await page.waitForTimeout(300);
  expect(Math.abs((await place()) - before)).toBeLessThan(2);
  // 狭い幅では、欄から離れると下に固定した行が戻って高さが変わるので、離れてから押す
  await field(page).blur();
  await down.click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const dock = document.querySelector(".nd-chat-dock")!.getBoundingClientRect();
        return dock.bottom <= innerHeight && document.querySelector(".nd-chat-flow")!.getBoundingClientRect().bottom <= dock.top + 1;
      }),
    )
    .toBe(true);
  await expect(down).toHaveCount(0);
});

test("上下キーで送った文をたどって書きかけの文へ戻る。複数行の文と折り返した文の途中では、行を移るだけで履歴を動かさない（#771）", async ({ page }) => {
  test.skip(page.viewportSize()!.width < 1024, "字の位置の測り方は幅で変わらない");
  await openChat(page, 2);
  // 改行の行。空の行も 1 行と数える
  await field(page).fill("one\n\nthree");
  await page.keyboard.press("ArrowUp");
  expect(await caret(page)).toBe(4);
  await page.keyboard.press("ArrowUp");
  expect(await caret(page)).toBeLessThan(4);
  await expect(field(page)).toHaveValue("one\n\nthree");
  for (const shown of ["発言 1", "発言 0"]) {
    await page.keyboard.press("ArrowUp");
    await expect(field(page)).toHaveValue(shown);
  }
  for (const shown of ["発言 1", "one\n\nthree"]) {
    await page.keyboard.press("ArrowDown");
    await expect(field(page)).toHaveValue(shown);
  }

  // 折り返した行。改行は無いが、上の行へ動くだけ
  const long = "折り返す長い文です。".repeat(14);
  await field(page).fill(long);
  await page.keyboard.press("ArrowUp");
  await expect(field(page)).toHaveValue(long);
  expect(await caret(page)).toBeLessThan(long.length);
});
