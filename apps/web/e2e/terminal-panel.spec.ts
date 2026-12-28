import { expect, type Locator, type Page, test } from "@playwright/test";
import { EDITOR_ID, containerOf, open, OTHER_SES, RELAY_URL, SES, TICKET, ago } from "./support/editor-session.ts";
import { type LocalWorld, listOf, receive } from "./support/local-server.ts";
import { layoutTab } from "./support/panel.ts";
import { CAT_READY, type FakeShells, fakeShells } from "./support/terminal-shell.ts";

// ターミナルパネル（docs/nd-factory/terminal-panel.md。#2978・#3192）。640 px 以上の幅のパネルの配置と、640 px 未満の会話を覆うパネルを見る。
// シェルは偽（support/terminal-shell.ts）で、端末の表示・中継の運び方・配置は本物を通す

test.setTimeout(60_000);

const flags = (on: boolean) => ({ "feature_flags.get": { ok: true, item: { flags: [{ name: "terminal_panel", on }] } } });

/** 会話を開き、ターミナルを開ける形にする */
async function openTalk(page: Page, { on = true, containerState = "running", replies = {} }: { on?: boolean; containerState?: string; replies?: Record<string, unknown> } = {}) {
  const shells = fakeShells();
  let made = 0;
  const { world, files } = await open(page, {
    shells,
    containerState,
    replies: {
      ...flags(on),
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
      ...replies,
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
  await page.getByRole("combobox").fill("ターミナルを開く");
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
/**
 * シェルの入力待ちに戻ってから cat を動かし、括弧つきの貼り付けを受けない形に端末が替わるまで待つ。
 * 替わる前に貼ると、貼った文が cat の行に残って後の表示に混ざる
 */
async function runCat(page: Page): Promise<void> {
  const cursorRow = rows(page).locator("> div", { has: page.locator(".xterm-cursor") });
  await expect(cursorRow).toHaveText(/\$\s*$/);
  await run(page, "cat");
  await expect(rows(page)).toContainText(CAT_READY);
}
/** 「⋯」から、選んでいるタブを別のペインへ動かす */
async function moveTo(page: Page, pane: "main" | "sub" | "terminal"): Promise<void> {
  await paneOf(page, "terminal").locator(".nd-layout-menu > button").click();
  await page.locator(`[data-control="move-to-${pane}"]`).click();
}
/** ターミナルが、会話の右のサブペインにある */
const expectBeside = (page: Page) =>
  expect(async () => {
    const [main, terminal] = [(await paneOf(page, "chat").boundingBox())!, (await paneOf(page, "terminal").boundingBox())!];
    expect(terminal.x).toBeGreaterThanOrEqual(main.x + main.width - 1);
    expect(terminal.y).toBe(main.y);
  }).toPass();
const lastResize = (shells: FakeShells) => shells.requests.findLast((request) => request.op === "resize");
/** 端末の外へ文字を貼る代わりに、入力の欄へ貼り付けの事象を送る */
const paste = (page: Page, text: string) =>
  input(page).evaluate((field, given) => {
    const data = new DataTransfer();
    data.setData("text/plain", given);
    field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);

test("一覧から開いてコマンドの結果が見え、動かしてもシェルが切れず、大きさが届く", async ({ page }) => {
  const { world, files, shells } = await openTalk(page);
  await openShell(page);
  await expect(tabs(page)).toContainText("ターミナル 1（");
  await run(page, "echo hello-terminal");
  await expect(rows(page)).toContainText("hello-terminal");
  const before = shells.requests.length;
  await moveTo(page, "sub");
  await expect(rows(page)).toContainText("hello-terminal");
  await expect.poll(() => shells.requests.slice(before).some(({ op }) => op === "resize")).toBe(true);
  const size = lastResize(shells) as { cols: number; rows: number };
  await input(page).focus();
  await run(page, "stty size");
  await expect(rows(page)).toContainText(`${size.rows} ${size.cols}`);
  // 開き直さず、同じシェルと同じ中継のまま
  expect(shells.requests.filter(({ op }) => op === "open")).toHaveLength(1);
  expect(world.calls.filter(({ name }) => name === "session_terminals.open")).toHaveLength(1);
  expect(files.connections()).toBe(1);
  // タブを替えても、出力と続きが残る
  await openTerminal(page);
  await expect(rows(page)).not.toContainText("hello-terminal");
  await tabs(page).first().click();
  await expect(rows(page)).toContainText("hello-terminal");
});

test("初めはターミナルペイン（メインペインの下）に開き、最後のタブを閉じるとペインが消え、サブペインへ動かすと次もそこに開く", async ({ page }) => {
  const { shells } = await openTalk(page);
  const url = page.url();
  const panes = await page.locator(".nd-panels .dv-groupview:visible").count();
  await openShell(page);
  const [main, terminal] = [(await paneOf(page, "chat").boundingBox())!, (await paneOf(page, "terminal").boundingBox())!];
  expect(terminal.y).toBeGreaterThanOrEqual(main.y + main.height - 1);
  expect(Math.abs(terminal.x - main.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(terminal.width - main.width)).toBeLessThanOrEqual(1);
  // 2 つ目は同じペインのタブに足す
  await openTerminal(page);
  await expect(tabs(page)).toHaveCount(2);
  await expect(paneOf(page, "terminal")).toHaveCount(1);
  await expect(tabs(page).nth(1)).toContainText("ターミナル 2");
  await expect.poll(() => shells.open()).toBe(2);
  // 閉じるとシェルも終わる。確認は出さない
  await tabs(page).nth(1).locator(".dv-default-tab-action").click();
  await tabs(page).first().locator(".dv-default-tab-action").click();
  await expect(tabs(page)).toHaveCount(0);
  await expect(page.locator(".nd-panels .dv-groupview:visible")).toHaveCount(panes);
  await expect.poll(() => shells.open()).toBe(0);
  expect(page.url()).toBe(url);

  await openShell(page);
  await moveTo(page, "sub");
  await expectBeside(page);
  await tabs(page).locator(".dv-default-tab-action").click();
  await openShell(page);
  await expectBeside(page);
  // 読み込み直すと、タブは残らず、出現場所だけを覚えている
  await page.reload();
  await expect(layoutTab(page, "chat")).toBeVisible();
  await expect(tabs(page)).toHaveCount(0);
  await openShell(page);
  await expectBeside(page);
});

test("日本語と色が出て、less と vim を矢印と Esc で使って抜けられる", async ({ page }) => {
  await openTalk(page);
  await openShell(page);
  await page.keyboard.insertText("echo 日本語の入力");
  await page.keyboard.press("Enter");
  await expect(rows(page)).toContainText("日本語の入力");
  await run(page, "ls");
  const colorOf = (text: string) => rows(page).locator("span", { hasText: text }).last().evaluate((span) => getComputedStyle(span).color);
  await expect(rows(page)).toContainText("日本語のフォルダー");
  const colors = await Promise.all([colorOf("フォルダー"), colorOf("赤"), rows(page).evaluate((all) => getComputedStyle(all).color)]);
  expect(new Set(colors).size).toBe(3);

  await run(page, "less x");
  await expect(rows(page)).toContainText("記録.txt");
  await expect(rows(page).locator("> div").first()).toHaveText(/^1 行目の記録/);
  await page.keyboard.press("ArrowDown");
  await expect(rows(page).locator("> div").first()).toHaveText(/^2 行目の記録/);
  await page.keyboard.press("q");
  await expect(rows(page)).toContainText("日本語のフォルダー");
  await expect(rows(page)).not.toContainText("行目の記録");

  await run(page, "vim x");
  await expect(rows(page).locator("> div").nth(1)).toHaveText(/^~/);
  await page.keyboard.type("ihello vim");
  await expect(rows(page)).toContainText("-- INSERT --");
  await page.keyboard.press("Escape");
  await expect(rows(page)).not.toContainText("-- INSERT --");
  await expect(rows(page)).toContainText("hello vim");
  await run(page, ":wq");
  await expect(rows(page)).not.toContainText("hello vim");
  await expect(rows(page)).toContainText("日本語のフォルダー");
});

test("複数行の貼り付けは、すぐ走りうるときだけパネルの中の帯で確かめる", async ({ page }) => {
  const { shells } = await openTalk(page);
  await openShell(page);
  const band = panel(page).locator(".nd-terminal-paste");
  // 括弧つきの貼り付けを受けるシェルには、そのまま貼る
  await paste(page, "echo 1\necho 2");
  await expect(rows(page)).toContainText("echo 2");
  await expect(band).toHaveCount(0);
  await page.keyboard.press("Enter");
  await runCat(page);
  await paste(page, "あ\nい\nう");
  await expect(band).toContainText("3 行を貼り付けます。改行ごとに実行されます");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await band.getByRole("button", { name: "1 行にする" }).click();
  await expect(rows(page)).toContainText("あ い う");
  await page.keyboard.press("Enter");
  await expect(rows(page)).toContainText("受けた: あ い う");
  const inputs = () => shells.requests.filter(({ op }) => op === "input").length;
  const sent = inputs();
  await paste(page, "え\nお");
  await band.getByRole("button", { name: "やめる" }).click();
  await expect(band).toHaveCount(0);
  await expect(input(page)).toBeFocused();
  expect(inputs()).toBe(sent);
});

test("止まったセッションでは、開けない理由と「再開」を出し、動き出すと自動で開く", async ({ page }) => {
  const { world } = await openTalk(page, { containerState: "stopped" });
  await openTerminal(page);
  await expect(notice(page)).toContainText("セッションが止まっています。再開すると開けます");
  await expect(notice(page).getByRole("button", { name: "再開", exact: true })).toBeVisible();
  expect(world.calls.filter(({ name }) => name === "session_terminals.open")).toHaveLength(0);
  world.replies["session_containers.list"] = listOf([containerOf("running"), containerOf("running", OTHER_SES)]);
  await receive(page);
  await expect(rows(page)).toContainText("/work/web$", { timeout: 20_000 });
  await expect(notice(page)).toHaveCount(0);
});

test("オフラインの間は開けない理由を出し、出力を残して、つながると続きから使える", async ({ page, context }) => {
  const { shells, files } = await openTalk(page);
  await openShell(page);
  await run(page, "echo before-offline");
  await expect(rows(page)).toContainText("before-offline");
  await context.setOffline(true);
  await expect(notice(page)).toContainText("オフラインです。オンラインになると開けます");
  await expect(rows(page)).toContainText("before-offline");
  await files.drop();
  await expect(panel(page).locator(".nd-terminal-panel")).toHaveAttribute("data-terminal-state", /reconnecting|blocked/);
  await context.setOffline(false);
  await expect(notice(page)).toHaveCount(0, { timeout: 30_000 });
  await expect(rows(page)).toContainText("続きの表示");
  const opens = shells.requests.flatMap((request) => (request.op === "open" ? [request.terminal_id] : []));
  expect(new Set(opens).size).toBe(1);
});

test("オフラインの間に開くと、開けない理由を出し、つながると開く", async ({ page, context }) => {
  await openTalk(page);
  // 1 度開いて閉じ、端末の部品を読み終えておく（配信物では Service Worker が控えから出す）
  await openShell(page);
  await tabs(page).locator(".dv-default-tab-action").click();
  await context.setOffline(true);
  await expect(page.locator(".nd-bar")).toContainText("オフライン");
  await openTerminal(page);
  await expect(notice(page)).toContainText("オフラインです。オンラインになると開けます");
  await context.setOffline(false);
  await expect(rows(page)).toContainText("/work/web$", { timeout: 30_000 });
});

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

/** モックの場面（docs/nd-factory/mock/terminal/README.md）ごとの、開き方と出る文 */
const SCENES: Readonly<Record<string, { state?: string; replies?: Record<string, unknown>; go: (page: Page, at: Awaited<ReturnType<typeof openTalk>>) => Promise<void>; says: string }>> = {
  panel: { go: openShell, says: "ターミナル" },
  paste: {
    go: async (page) => {
      await openShell(page);
      await runCat(page);
      await paste(page, "a\nb\nc");
    },
    says: "3 行を貼り付けます",
  },
  reconnect: {
    go: async (page, { world, files }) => {
      await openShell(page);
      // つなぎ直しの答えを返さない
      for (const name of ["session_terminals.open", "session_editors.open"]) world.replies[name] = () => new Promise(() => {});
      await files.drop();
    },
    says: "接続し直しています",
  },
  ended: {
    go: async (page) => {
      await openShell(page);
      await run(page, "exit");
    },
    says: "シェルが終わりました（終了コード 0）",
  },
  stopped: { state: "stopped", go: openTerminal, says: "再開すると開けます" },
  offline: {
    go: async (page) => {
      await openShell(page);
      await page.context().setOffline(true);
    },
    says: "オンラインになると開けます",
  },
  pcoffline: {
    go: async (page, { world }: { world: LocalWorld }) => {
      world.machine = { ...world.machine, state: "offline" };
      await receive(page);
      await openTerminal(page);
    },
    says: "PC と接続していません",
  },
  denied: { replies: { "session_terminals.open": { ok: false, status: 403, reason: "terminal_not_owner" } }, go: openTerminal, says: "ターミナルは PC のオーナーだけが開けます" },
};

const PHONE = { width: 390, height: 780 };

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`モックの場面（${colorScheme}）`, () => {
    test.use({ colorScheme });
    for (const [scene, { state, replies, go, says }] of Object.entries(SCENES)) for (const [name, viewport] of [["PC", { width: 1280, height: 800 }], ["スマートフォン", PHONE]] as const) {
      test(`${scene} は、${name}の幅ではみ出さない`, async ({ page }) => {
        await page.setViewportSize(viewport);
        const at = await openTalk(page, { ...(state === undefined ? {} : { containerState: state }), ...(replies === undefined ? {} : { replies }) });
        await go(page, at);
        await expect(panel(page).or(tabs(page)).first()).toBeVisible();
        if (scene !== "panel") await expect(panel(page)).toContainText(says, { timeout: 20_000 });
        await expectInside(page);
        if (process.env["TERMINAL_SHOTS"] !== undefined) await page.screenshot({ path: `${process.env["TERMINAL_SHOTS"]}/${scene}-${viewport.width}-${colorScheme}.png` });
      });
    }
  });
}

/** 会話の見出しの「⋯」から、「ターミナルに接続」のダイアログを開く */
async function openConnect(page: Page): Promise<Locator> {
  await page.locator(".nd-head-menu > button").click();
  await page.getByRole("button", { name: "ターミナルに接続" }).click();
  return page.getByRole("dialog", { name: "ターミナルに接続" });
}

for (const [name, viewport] of [["PC", { width: 1280, height: 800 }], ["スマートフォン", PHONE]] as const) {
  test(`「⋯」の「ターミナルに接続」の先頭からターミナルパネルを開け、PC で打つコマンドも残る（${name}の幅）`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openTalk(page);
    const dialog = await openConnect(page);
    await expect(dialog.getByRole("button").first()).toHaveText("ターミナルパネルで開く");
    const [entry, shell] = [(await dialog.locator('[data-part="terminal-panel"]').boundingBox())!, (await dialog.locator('[data-part="terminal-shell"]').boundingBox())!];
    expect(entry.y + entry.height).toBeLessThanOrEqual(shell.y);
    await expect(dialog.locator("pre")).toHaveText([/^docker exec .* bash$/, /^docker exec .* tmux -L ndf-lanes attach -t session$/]);
    expect(await dialog.evaluate((box) => box.scrollWidth <= box.clientWidth)).toBe(true);
    if (process.env["TERMINAL_SHOTS"] !== undefined) await page.screenshot({ path: `${process.env["TERMINAL_SHOTS"]}/menu-${viewport.width}.png` });
    await dialog.getByRole("button", { name: "ターミナルパネルで開く" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(rows(page)).toContainText("/work/web$");
    await expect(input(page)).toBeFocused();
  });
}

test("止まったセッションの「ターミナルに接続」は、ボタンの代わりに開けない理由を出す", async ({ page }) => {
  await openTalk(page, { containerState: "stopped" });
  const dialog = await openConnect(page);
  await expect(dialog.locator('[data-part="terminal-panel"]')).toHaveText("セッションが止まっています。再開すると開けます");
  await expect(dialog.locator("pre")).toHaveCount(2);
});

test("トグルが Off の間は、「ターミナルに接続」に PC で打つコマンドだけを出す", async ({ page }) => {
  await openTalk(page, { on: false });
  const dialog = await openConnect(page);
  await expect(dialog.locator("pre")).toHaveCount(2);
  await expect(dialog.getByRole("button", { name: "ターミナルパネルで開く" })).toHaveCount(0);
});

test("シェルが終わったら、同じタブで新しいシェルを開ける", async ({ page }) => {
  await openTalk(page);
  await openShell(page);
  await run(page, "exit");
  await expect(notice(page)).toContainText("シェルが終わりました（終了コード 0）");
  await expect(tabs(page)).toHaveCount(1);
  await notice(page).getByRole("button", { name: "新しいシェルを開く" }).click();
  await expect(notice(page)).toHaveCount(0);
  await expect(rows(page)).toContainText("/work/web$");
  await expect(tabs(page)).toHaveCount(1);
});

test("9 つ目は開かず、開いているタブで 8 つまでであることを知らせる", async ({ page }) => {
  await openTalk(page);
  for (let count = 1; count <= 8; count += 1) {
    await openTerminal(page);
    await expect(tabs(page)).toHaveCount(count);
  }
  await expect(rows(page)).toContainText("/work/web$");
  await expect(notice(page)).toHaveCount(0);
  await openTerminal(page);
  await expect(notice(page)).toContainText("このセッションのターミナルは 8 つまでです");
  await expect(tabs(page)).toHaveCount(8);
});

test("トグルが Off の間は、どの幅でも入口が出ない", async ({ page }) => {
  const { world } = await openTalk(page, { on: false });
  const search = async () => {
    await page.locator('[data-nav="search"]').click();
    await page.getByRole("combobox").fill("ターミナル");
    await expect(page.getByRole("dialog").getByRole("status")).toBeVisible();
  };
  for (const [on, width, count] of [[false, 1280, 0], [false, 390, 0], [true, 390, 1], [true, 1280, 1]] as const) {
    Object.assign(world.replies, flags(on));
    await page.setViewportSize({ width, height: 800 });
    await page.reload();
    await search();
    await expect(option(page)).toHaveCount(count);
  }
});

test("640〜1023 px では 1 つのペインのタブに足し、幅を替えても同じシェルを使い続ける", async ({ page }) => {
  const { shells } = await openTalk(page);
  await page.setViewportSize({ width: 800, height: 900 });
  await openShell(page);
  await expect(paneOf(page, "terminal").locator('[data-layout-tab="chat"]')).toHaveCount(1);
  await run(page, "echo kept-output");
  await expect(rows(page)).toContainText("kept-output");
  for (const width of [1280, 500, 1280]) await page.setViewportSize({ width, height: 800 });
  await expect(tabs(page)).toHaveCount(1);
  await tabs(page).click();
  await expect(rows(page)).toContainText("kept-output");
  expect(shells.requests.filter(({ op }) => op === "open")).toHaveLength(1);
});

test.describe("640 px 未満", () => {
  test.use({ viewport: { width: 390, height: 780 } });
  const cover = (page: Page) => page.locator('aside.nd-panel[data-panel="terminal"]');
  const key = (page: Page, name: string) => panel(page).getByRole("group", { name: "ターミナルのキー" }).getByRole("button", { name, exact: true });
  const title = (page: Page, number: number) => cover(page).getByRole("button", { name: `ターミナル ${number}`, exact: true });
  const boxOf = async (at: Locator) => (await at.boundingBox())!;

  test("1 つずつ全体に出し、「戻る」で会話へ戻る", async ({ page }) => {
    const { shells } = await openTalk(page);
    const talk = page.url();
    await openShell(page);
    expect(page.url()).toBe(`${talk}?panel=terminal`);
    const box = await boxOf(cover(page));
    expect([box.x, box.width]).toEqual([0, 390]);
    expect(box.y + box.height).toBeCloseTo(780, 0);
    await expect(page.locator(".nd-local-main")).toBeHidden();
    // 1 つだけなら、題は切り替えのボタンにしない
    await expect(cover(page)).toContainText("ターミナル 1");
    await expect(title(page, 1)).toHaveCount(0);
    await cover(page).getByRole("button", { name: "戻る", exact: true }).click();
    await expect(cover(page)).toHaveCount(0);
    await expect(page.locator(".nd-local-main")).toBeVisible();
    expect(page.url()).toBe(talk);
    // 戻っても、シェルは終わらない
    expect(shells.open()).toBe(1);
  });

  test("キーの列は本文の下に並び、「Ctrl」が 2 行に折れず、less と vim を抜けられる", async ({ page }) => {
    await openTalk(page);
    await openShell(page);
    const names = ["Esc", "Tab", "Ctrl", "↑", "↓", "←", "→", "|", "~", "/"];
    await expect(panel(page).getByRole("group", { name: "ターミナルのキー" }).getByRole("button")).toHaveText(names);
    const screen = await boxOf(panel(page).locator(".nd-terminal-screen"));
    expect((await boxOf(key(page, "Ctrl"))).y).toBeGreaterThanOrEqual(screen.y + screen.height - 1);
    const lines = await key(page, "Ctrl").evaluate((button) => {
      const range = document.createRange();
      range.selectNodeContents(button);
      return range.getClientRects().length;
    });
    expect(lines).toBe(1);

    await run(page, "less x");
    await expect(rows(page).locator("> div").first()).toHaveText(/^1 行目の記録/);
    await key(page, "↓").click();
    await expect(rows(page).locator("> div").first()).toHaveText(/^2 行目の記録/);
    await page.keyboard.press("q");
    await run(page, "vim x");
    await page.keyboard.type("ihello");
    await expect(rows(page)).toContainText("-- INSERT --");
    await key(page, "Esc").click();
    await expect(rows(page)).not.toContainText("-- INSERT --");
    // 押しても、端末のフォーカスは外れない
    await expect(input(page)).toBeFocused();
  });

  test("スマートフォンのキーボードが出ている間、キーの列をその上に置く", async ({ page }) => {
    await openTalk(page);
    await openShell(page);
    // Playwright はスマートフォンのキーボードを出せないので、見えている高さだけを縮める
    await page.evaluate(() => {
      Object.defineProperty(visualViewport, "height", { value: 460, configurable: true });
      visualViewport!.dispatchEvent(new Event("resize"));
    });
    await expect.poll(async () => {
      const { y, height } = await boxOf(key(page, "Ctrl"));
      return y + height;
    }).toBeLessThanOrEqual(460);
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
      const textRight = await title(page, number).evaluate((button) => {
        const range = document.createRange();
        range.selectNodeContents(button);
        return range.getBoundingClientRect().right;
      });
      expect(textRight).toBeLessThanOrEqual(close.x);
    }
    await title(page, 1).click();
    await expect(rows(page)).toContainText("first-shell");
    await cover(page).getByRole("button", { name: "ターミナル 1 を閉じる" }).click();
    await expect(title(page, 3)).toHaveAttribute("aria-current", "true");
    await expect.poll(() => shells.open()).toBe(2);
    for (const number of [3, 2]) await cover(page).getByRole("button", { name: `ターミナル ${number} を閉じる` }).click();
    await expect(cover(page)).toHaveCount(0);
    await expect.poll(() => page.url()).toBe(talk);
    await expect.poll(() => shells.open()).toBe(0);
  });

  test("幅を広げても同じシェルを使い続け、読み込み直すと会話へ戻る", async ({ page }) => {
    const { shells } = await openTalk(page);
    const talk = page.url();
    await openShell(page);
    await run(page, "echo kept-output");
    await expect(rows(page)).toContainText("kept-output");
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(tabs(page)).toHaveCount(1);
    await tabs(page).click();
    await expect(rows(page)).toContainText("kept-output");
    await page.setViewportSize({ width: 390, height: 780 });
    await expect(rows(page)).toContainText("kept-output");
    expect(shells.requests.filter(({ op }) => op === "open")).toHaveLength(1);
    await page.reload();
    await expect(page.locator(".nd-local-main")).toBeVisible();
    await expect(cover(page)).toHaveCount(0);
    await expect.poll(() => page.url()).toBe(talk);
  });
});
