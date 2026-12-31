import { expect, type Locator, type Page, test } from "@playwright/test";
import { EDITOR_ID, open, RELAY_URL, SES, TICKET, ago } from "./support/editor-session.ts";
import { layoutTab } from "./support/panel.ts";
import { CAT_READY, fakeShells } from "./support/terminal-shell.ts";

// ターミナルパネル（docs/nd-factory/terminal-panel.md。#2978・#3192）の、ブラウザーでしか確かめられない所。
// 開いて使い、動かし、幅を替え、読み込み直すまでの流れ・オフライン・640 px 未満の会話を覆うパネルの配置を見る。
// 貼り付けの帯・キーの符号・配色は test/terminal-display.test.tsx、開けない理由・上限・入口・「ターミナルに接続」は test/terminal-panels.test.tsx、つなぎ直しは test/terminal-tabs.test.ts が見る。
// シェルは偽（support/terminal-shell.ts）で、端末の表示・中継の運び方・配置は本物を通す

/** 会話を開き、ターミナルを開ける形にする */
async function openTalk(page: Page) {
  const shells = fakeShells();
  let made = 0;
  const { world, files } = await open(page, {
    shells,
    replies: {
      "feature_flags.get": { ok: true, item: { flags: [{ name: "terminal_panel", on: true }] } },
      // つないでいる中継があれば、新しいチケットを返さない
      "session_terminals.open": (item: Record<string, unknown>) => ({
        ok: true,
        item: {
          terminal_id: item["terminal_id"] ?? `trm_01935b4e-7c2a-7d10-8f3e-0000000${String((made += 1)).padStart(5, "0")}`,
          session_id: SES,
          link: item["editor_id"] === undefined ? { editor_id: EDITOR_ID, relay_url: RELAY_URL, ticket: TICKET, ticket_expires_at: ago(-60) } : null,
        },
      }),
      "session_terminals.close": (item: Record<string, unknown>) => ({ ok: true, item: { terminal_id: item["terminal_id"], session_id: SES } }),
    },
  });
  return { world, files, shells };
}

const tabs = (page: Page) => layoutTab(page, "terminal");
const panel = (page: Page) => page.locator('.nd-panel[data-terminal]:visible');
const rows = (page: Page) => panel(page).locator(".xterm-rows");
const notice = (page: Page) => panel(page).locator(".nd-terminal-notice");
const input = (page: Page) => panel(page).getByRole("textbox", { name: "ターミナルの入力" });
const option = (page: Page) => page.locator('[data-candidate="action:open-terminal"]');
const paneOf = (page: Page, kind: string) => page.locator(`.nd-panels .dv-groupview:has([data-layout-tab="${kind}"])`);

/** 検索・コマンドの一覧から開く */
async function openTerminal(page: Page): Promise<void> {
  await page.locator('[data-nav="search"]').click();
  await page.getByRole("combobox", { name: "セッション・プロジェクト・設定・操作を探す" }).fill("ターミナルを開く");
  await option(page).click();
}
/** 開いて、シェルの入力待ちが見えるまで待つ */
async function openShell(page: Page): Promise<void> {
  await openTerminal(page);
  await expect(rows(page)).toContainText("/work/web$");
  await expect(input(page)).toBeFocused();
}
async function run(page: Page, command: string): Promise<void> {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}
/** 「⋯」から、選んでいるタブをサブペインへ動かす */
async function moveToSub(page: Page): Promise<void> {
  await paneOf(page, "terminal").locator(".nd-layout-menu > button").click();
  await page.locator('[data-control="move-to-sub"]').click();
}
/** ターミナルのタブを、kind のタブのあるペインの下の端へ落とす。落とす前の枠が、落とした後のターミナルペインと同じ位置と大きさか */
async function dropBelow(page: Page, kind: string, name: string): Promise<void> {
  const [from, to] = [(await tabs(page).boundingBox())!, (await paneOf(page, kind).locator(".dv-content-container").boundingBox())!];
  await page.mouse.move(from.x + 12, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 5 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height * 0.9, { steps: 5 });
  // Playwright は、新しい要素に入った 1 歩では dragover を出さないので、同じ要素の中でもう 1 歩動かす
  await page.mouse.move(to.x + to.width / 2 + 1, to.y + to.height * 0.9);
  await expect(page.locator(".nd-drop-frame")).toHaveText(name);
  const framed = await page.locator(".nd-drop-frame").boundingBox();
  await page.mouse.up();
  await expect.poll(() => paneOf(page, "terminal").boundingBox()).toEqual(framed);
}
/** ターミナルが、会話の右のサブペインにある */
const expectBeside = (page: Page) =>
  expect(async () => {
    const [main, terminal] = [(await paneOf(page, "chat").boundingBox())!, (await paneOf(page, "terminal").boundingBox())!];
    expect(terminal.x).toBeGreaterThanOrEqual(main.x + main.width - 1);
    expect(terminal.y).toBe(main.y);
  }).toPass();
/** 改行ごとに走りうる形で 3 行を貼り、確かめの帯を出す。括弧つきの貼り付けを受けない形に端末が替わるまで待ってから貼る */
async function openPasteBand(page: Page): Promise<void> {
  await run(page, "cat");
  await expect(rows(page)).toContainText(CAT_READY);
  await paste(page, "あ\nい\nう");
  await expect(panel(page).locator(".nd-terminal-paste")).toContainText("3 行を貼り付けます");
}
/** 端末の外へ文字を貼る代わりに、入力の欄へ貼り付けの事象を送る */
const paste = (page: Page, text: string) =>
  input(page).evaluate((field, given) => {
    const data = new DataTransfer();
    data.setData("text/plain", given);
    field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);

/** ページにもパネルにも、横のはみ出しが無い。端末の中は端末が自分の枠で切り、キーの列は入りきらなければ横に送る。scrolls は、ほかに横に送る所 */
async function expectInside(page: Page, scrolls: readonly string[] = []): Promise<void> {
  const faults = await page.evaluate((given) => {
    // 640 px 未満では、上の題と「戻る」も含む外側の枠
    const root = document.querySelector<HTMLElement>('.nd-panel[data-panel="terminal"]');
    if (root === null) return ["パネルが無い"];
    const box = root.getBoundingClientRect();
    const out = document.documentElement.scrollWidth > innerWidth ? [`ページの横幅 ${document.documentElement.scrollWidth}`] : [];
    for (const one of root.querySelectorAll<HTMLElement>("*")) {
      if (one.closest(given) !== null || !one.checkVisibility()) continue;
      const { left, right, bottom, width } = one.getBoundingClientRect();
      if (width > 1 && (right > box.right + 1 || left < box.left - 1 || bottom > box.bottom + 1)) out.push(`${one.tagName}.${one.className}`);
    }
    return out;
  }, [".xterm", ".nd-terminal-keys > *", ...scrolls.map((scroll) => `${scroll} > *`)].join());
  expect(faults).toEqual([]);
}

test("会話の下に開いてコマンドを使い、右端まで広げて戻しても、サブペインと狭い幅へ動かしても同じシェルが続き、読み込み直しても出現場所を覚えている", async ({ page }) => {
  const { world, files, shells } = await openTalk(page);
  const url = page.url();
  await openShell(page);
  const [main, terminal] = [(await paneOf(page, "chat").boundingBox())!, (await paneOf(page, "terminal").boundingBox())!];
  expect(terminal.y).toBeGreaterThanOrEqual(main.y + main.height - 1);
  expect(Math.abs(terminal.x - main.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(terminal.width - main.width)).toBeLessThanOrEqual(1);
  await run(page, "echo kept-output");
  await expect(rows(page)).toContainText("kept-output");

  // 右端まで広げて戻しても、出力と会話の書きかけと、会話の読んでいた位置が残る。広げた列の数がシェルへ届く
  const draft = paneOf(page, "chat").locator("textarea");
  await draft.fill("書きかけの指示");
  await page.getByRole("button", { name: "進捗", exact: true }).click();
  await expect(layoutTab(page, "progress")).toBeVisible();
  const body = paneOf(page, "chat").locator(".nd-body").first();
  await body.evaluate((element) => void (element.scrollTop = 60));
  const narrow = shells.requests.length;
  await dropBelow(page, "progress", "ターミナルペイン（右端まで）");
  const [side, sub, wide] = [(await paneOf(page, "side").boundingBox())!, (await paneOf(page, "progress").boundingBox())!, (await paneOf(page, "terminal").boundingBox())!];
  expect(wide.x).toBeCloseTo(side.x + side.width, 0);
  expect(wide.x + wide.width).toBeCloseTo(page.viewportSize()!.width, 0);
  expect(wide.y).toBeGreaterThanOrEqual(sub.y + sub.height - 1);
  await expect(rows(page)).toContainText("kept-output");
  await expect(draft).toHaveValue("書きかけの指示");
  expect(await body.evaluate((element) => element.scrollTop)).toBe(60);
  await expect.poll(() => shells.requests.slice(narrow).some(({ op }) => op === "resize")).toBe(true);
  await dropBelow(page, "chat", "ターミナルペイン（メインペインの下だけ）");
  await expect(rows(page)).toContainText("kept-output");
  await expect(draft).toHaveValue("書きかけの指示");
  expect(await body.evaluate((element) => element.scrollTop)).toBe(60);
  await layoutTab(page, "progress").locator(".dv-default-tab-action").click();
  await expect(layoutTab(page, "progress")).toHaveCount(0);

  // 動かすと、置いた所の大きさがシェルへ届く
  const before = shells.requests.length;
  await moveToSub(page);
  await expectBeside(page);
  await expect(rows(page)).toContainText("kept-output");
  await expect.poll(() => shells.requests.slice(before).some(({ op }) => op === "resize")).toBe(true);
  for (const width of [800, 500, 1280]) await page.setViewportSize({ width, height: 800 });
  await expect(tabs(page)).toHaveCount(1);
  await tabs(page).click();
  await expect(rows(page)).toContainText("kept-output");
  expect(shells.requests.filter(({ op }) => op === "open")).toHaveLength(1);
  expect(world.calls.filter(({ name }) => name === "session_terminals.open")).toHaveLength(1);
  expect(files.connections()).toBe(1);

  await input(page).focus();
  await openPasteBand(page);
  await expectInside(page);

  // 閉じるとシェルも終わる。確認は出さない
  await tabs(page).locator(".dv-default-tab-action").click();
  await expect(tabs(page)).toHaveCount(0);
  await expect.poll(() => shells.open()).toBe(0);
  expect(page.url()).toBe(url);
  await page.reload();
  await expect(layoutTab(page, "chat")).toBeVisible();
  await expect(tabs(page)).toHaveCount(0);
  await openShell(page);
  await expectBeside(page);
});

test("オフラインの間は開けない理由を出し、出力を残して、つながると続きから使える", async ({ page, context }) => {
  const { shells, files } = await openTalk(page);
  await openShell(page);
  await run(page, "echo before-offline");
  await expect(rows(page)).toContainText("before-offline");
  await context.setOffline(true);
  await expect(notice(page)).toContainText("オフラインです。オンラインになると開けます");
  await expect(rows(page)).toContainText("before-offline");
  await expectInside(page);
  await files.drop();
  await expect(panel(page).locator(".nd-terminal-panel")).toHaveAttribute("data-terminal-state", /reconnecting|blocked/);
  await context.setOffline(false);
  await expect(notice(page)).toHaveCount(0, { timeout: 30_000 });
  await expect(rows(page)).toContainText("続きの表示");
  const opens = shells.requests.flatMap((request) => (request.op === "open" ? [request.terminal_id] : []));
  expect(new Set(opens).size).toBe(1);
});

test.describe("640 px 未満", () => {
  test.use({ viewport: { width: 390, height: 780 } });
  const cover = (page: Page) => page.locator('aside.nd-panel[data-panel="terminal"]');
  const key = (page: Page, name: string) => panel(page).getByRole("group", { name: "ターミナルのキー" }).getByRole("button", { name, exact: true });
  const title = (page: Page, number: number) => cover(page).getByRole("button", { name: `ターミナル ${number}`, exact: true });
  const boxOf = async (at: Locator) => (await at.boundingBox())!;
  /** ボタンの文字を描いた範囲。lines は折れた行の数 */
  const textOf = (button: Locator) =>
    button.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return { right: range.getBoundingClientRect().right, lines: range.getClientRects().length };
    });

  test("会話を覆って開き、キーの列は折れずに本文の下とスマートフォンのキーボードの上に並び、less を矢印で送れて、「戻る」で会話へ戻る", async ({ page }) => {
    const { shells } = await openTalk(page);
    const talk = page.url();
    await openShell(page);
    expect(page.url()).toBe(`${talk}?panel=terminal`);
    const box = await boxOf(cover(page));
    expect([box.x, box.width]).toEqual([0, 390]);
    expect(box.y + box.height).toBeCloseTo(780, 0);
    await expect(page.locator(".nd-local-main")).toBeHidden();
    const screen = await boxOf(panel(page).locator(".nd-terminal-screen"));
    expect((await boxOf(key(page, "Ctrl"))).y).toBeGreaterThanOrEqual(screen.y + screen.height - 1);
    expect((await textOf(key(page, "Ctrl"))).lines).toBe(1);

    await run(page, "less x");
    await expect(rows(page).locator("> div").first()).toHaveText(/^1 行目の記録/);
    await key(page, "↓").click();
    await expect(rows(page).locator("> div").first()).toHaveText(/^2 行目の記録/);
    // 押しても、端末のフォーカスは外れない
    await expect(input(page)).toBeFocused();
    await page.keyboard.press("q");
    await openPasteBand(page);
    await expectInside(page);

    // Playwright はスマートフォンのキーボードを出せないので、見えている高さだけを縮める
    await page.evaluate(() => {
      Object.defineProperty(visualViewport, "height", { value: 460, configurable: true });
      visualViewport!.dispatchEvent(new Event("resize"));
    });
    await expect.poll(async () => {
      const { y, height } = await boxOf(key(page, "Ctrl"));
      return y + height;
    }).toBeLessThanOrEqual(460);

    await cover(page).getByRole("button", { name: "戻る", exact: true }).click();
    await expect(cover(page)).toHaveCount(0);
    await expect(page.locator(".nd-local-main")).toBeVisible();
    expect(page.url()).toBe(talk);
    // 戻っても、シェルは終わらない
    expect(shells.open()).toBe(1);
  });

  test("2 つ以上あれば上の題で切り替え、題が「×」に重ならず、「×」でシェルを終える", async ({ page }) => {
    const { shells } = await openTalk(page);
    const talk = page.url();
    await openShell(page);
    await run(page, "echo first-shell");
    await expect(rows(page)).toContainText("first-shell");
    for (const count of [2, 3]) {
      await openTerminal(page);
      await expect(title(page, count)).toHaveAttribute("aria-current", "true");
      await expect.poll(() => shells.open()).toBe(count);
    }
    await expectInside(page, [".nd-terminal-switch"]);
    for (const number of [1, 2, 3]) {
      const close = await boxOf(cover(page).getByRole("button", { name: `ターミナル ${number} を閉じる` }));
      expect((await textOf(title(page, number))).right).toBeLessThanOrEqual(close.x);
    }
    await title(page, 1).click();
    await expect(rows(page)).toContainText("first-shell");
    for (const number of [1, 3, 2]) await cover(page).getByRole("button", { name: `ターミナル ${number} を閉じる` }).click();
    await expect(cover(page)).toHaveCount(0);
    await expect.poll(() => page.url()).toBe(talk);
    await expect.poll(() => shells.open()).toBe(0);
  });
});
