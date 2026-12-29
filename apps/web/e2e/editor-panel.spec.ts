import { expect, type Page, test } from "@playwright/test";
import { type FakeWorkspace, sha256 } from "./support/editor-relay.ts";
import { closeList, code, DESIGN, expectInside, isPhone, LINE_42, LIST, listTab, open, openList, OTHER, OTHER_SESSION, paneIn, panel, reads, SES, SESSION, stateText, TICKET, tree, typeAtEnd, writes } from "./support/editor-session.ts";
import type { LocalWorld } from "./support/local-server.ts";
import { layoutTab, materialPanel, showChat } from "./support/panel.ts";

// ファイルのタブ（#682・#1738・#2678。docs/nd-factory/editor-tabs.md）の、ブラウザーでしか確かめられない所。
// 会話から開いて編集し、AI の変更とぶつかって差分で選び、閉じるまでの流れが、どの幅（phone・tablet・desktop の project）でもはみ出さないこと・
// ペインと幅を移っても書きかけと接続が残ること・端末と URL にファイルの名前が残らないこと・配色のトークン・フォーカスの戻り先を見る。
// 閉じるときの確認・知らせの出し分け・送る値・開く場所の決め方は test/editor-*.test.tsx が見る。
// 中継は偽にし（support/editor-relay.ts）、nd ランタイムの側として鍵を交わし、作り物の作業場所でファイルの操作に答える

/** 保存する。広い幅は Ctrl S、スマートフォンの幅は下の「保存」 */
async function save(page: Page): Promise<void> {
  if (isPhone(page)) await panel(page).getByRole("button", { name: "保存", exact: true }).click();
  else {
    await code(page).focus();
    await page.keyboard.press("Control+s");
  }
}

/** 会話のタブ */
const chatTab = (page: Page) => page.locator('.nd-panels .dv-tab:has([data-layout-tab="chat"])');

/** セッションの一覧から、もう 1 つのセッションの会話を開く */
async function openOther(page: Page): Promise<void> {
  await page.locator(`.nd-sessions [data-local-session="${OTHER.session_id}"]`).getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`${OTHER_SESSION}$`));
  await expect(page.locator(".nd-question-card")).toContainText("src/invoice/list.ts:7");
}

/** そのセッションのエディターを 1 度だけ開き、閉じず、中継へつなぎ直していない */
function expectSameLink(world: LocalWorld, files: FakeWorkspace, session: string): void {
  const sessionsOf = (name: string) => world.calls.filter((call) => call.name === name && call.item["session_id"] === session).length;
  expect([sessionsOf("session_editors.open"), sessionsOf("session_editors.close"), files.connections()]).toEqual([1, 0, 1]);
}

/** 開くファイルと行・接続チケットが、ページの URL と、どの枠の URL にも入っていない */
function expectNothingInUrls(page: Page, words: readonly string[]): void {
  for (const url of [page.url(), ...page.frames().map((frame) => frame.url())]) for (const word of [TICKET, ...words]) expect(url, url).not.toContain(word);
}

/** トークンの変数の、今の配色での色（rgb の形） */
const tokenColor = (page: Page, name: string) =>
  page.evaluate((name) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, name);

/** 本文の色（地の色と、42 行目のキーワードの return の色） */
const editorColors = (page: Page) =>
  page.evaluate(() => {
    const editor = document.querySelector('[data-part="editor-code"] .cm-editor')!;
    const keyword = [...editor.querySelectorAll(".cm-line span")].find((span) => span.textContent === "return");
    if (keyword === undefined) return { ground: getComputedStyle(editor).backgroundColor, keyword: `色分けが無い ${editor.querySelector(".cm-line")?.innerHTML ?? ""}` };
    return { ground: getComputedStyle(editor).backgroundColor, keyword: getComputedStyle(keyword).color };
  });

test("会話のファイル名:行から開いて編集し、AI の変更とぶつかったら差分で選んで保存し、閉じる。どの段でも、はみ出さない", async ({ page }) => {
  const { files } = await open(page);
  await openList(page);
  await expect(panel(page).locator(".cm-activeLine")).toHaveText(LINE_42);
  // 1024 px 未満では、会話の代わりに出す
  if (page.viewportSize()!.width < 1024) await expect(page.locator(".nd-local-main")).toBeHidden();
  await expectInside(page);

  await typeAtEnd(page, " // 一");
  await expect(stateText(page)).toHaveText("保存していない変更");
  await expect(listTab(page)).toContainText("●");
  await save(page);
  await expect(stateText(page)).toHaveText("保存済み");
  expect(writes(files)).toEqual([{ op: "write", path: "src/invoice/list.ts", content: `${LIST} // 一`, base: sha256(LIST) }]);
  await code(page).focus();
  await page.keyboard.press("Control+f");
  await expect(panel(page).locator(".cm-search input[name=search]")).toBeFocused();
  await expectInside(page);

  await typeAtEnd(page, " // 二");
  const theirs = LIST.replace("byNewest", "byOldest");
  await files.change("src/invoice/list.ts", theirs);
  await expect(panel(page).getByRole("alert")).toContainText("このファイルを AI が変更しました");
  await expectInside(page);
  await panel(page).getByRole("alert").getByRole("button", { name: "差分を見る" }).click();
  await expect(panel(page).locator(".cm-merge-a")).toContainText("byOldest");
  await expect(panel(page).locator(".cm-merge-b")).toContainText("// 二");
  await expectInside(page);
  await panel(page).getByRole("button", { name: "自分の方で保存" }).click();
  await expect(stateText(page)).toHaveText("保存済み");
  expect(writes(files).at(-1)).toEqual({ op: "write", path: "src/invoice/list.ts", content: `${LIST} // 一 // 二`, base: sha256(theirs) });

  await closeList(page);
  await expect(listTab(page)).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // スマートフォンの幅では、最後の 1 つを閉じるとリポジトリのページに替わる
  if (isPhone(page)) await expect(tree(page)).toBeVisible();
});

test.describe("4 つのペインを並べる幅", () => {
  test.skip(({ viewport }) => viewport!.width < 1024, "1024 px 以上で見る");

  test("別のセッション・サブペイン・狭い幅へ移り、会話のタブを閉じても、書きかけと接続を保って保存できる。端末の配置と URL に、ファイルの名前を残さない", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { world, files } = await open(page);
    await openList(page);
    await typeAtEnd(page, "// 書きかけ");
    await showChat(page);
    await openOther(page);
    await listTab(page).click();
    await expect(page).toHaveURL(new RegExp(`${SESSION}\\?panel=editor$`));
    await expect(code(page)).toContainText("// 書きかけ");
    const stored = () => page.evaluate(() => JSON.stringify({ ...localStorage }));
    await expect.poll(stored).toContain("claude-");
    const kept = await stored();
    for (const word of ["list.ts", "invoice", "editor:"]) expect(kept).not.toContain(word);
    expectNothingInUrls(page, ["invoice", "list.ts"]);

    const pane = (kind: string) => page.locator(`.nd-panels .dv-groupview:has([data-layout-tab="${kind}"])`);
    await paneIn(page, false).locator(".nd-layout-menu > .nd-menu-button").click();
    await page.locator('[data-control="move-to-sub"]').click();
    await expect(pane("editor").locator('[data-layout-tab="chat"]')).toHaveCount(0);
    const [side, sub] = [(await pane("side").boundingBox())!, (await pane("editor").boundingBox())!];
    expect([sub.y, sub.height]).toEqual([side.y, side.height]);
    expect(Math.round(sub.x + sub.width)).toBe(1440);

    for (const width of [1000, 600, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(code(page)).toContainText("// 書きかけ");
      await expect(listTab(page)).toContainText("●");
    }
    await expect(chatTab(page)).toHaveCount(1);
    await chatTab(page).locator(".dv-default-tab-action").click({ force: true });
    await expect(chatTab(page)).toHaveCount(0);
    await expect(code(page)).toContainText("// 書きかけ");
    await save(page);
    await expect(stateText(page)).toHaveText("保存済み");
    expect(files.files.get("src/invoice/list.ts")).toBe(`${LIST}// 書きかけ`);
    expectSameLink(world, files, SES);

    await page.reload();
    await expect(chatTab(page)).toHaveCount(1);
    await expect(layoutTab(page, "editor")).toHaveCount(0);
  });

  test("承認資料の差分のファイルの名前から、会話のファイルのタブが開き、メインの作業場所のファイルなら差分のバージョンと違いうることを出す", async ({ page }) => {
    const { files } = await open(page, { path: `${SESSION}?panel=approval&id=${String(DESIGN["approval_id"])}` });
    const material = materialPanel(page, "承認資料");
    await material.getByRole("button", { name: /^差分/ }).click();
    await material.getByRole("button", { name: "+++ b/docs/design.md" }).click();
    await expect(code(page)).toContainText("本文");
    expect(reads(files)).toEqual([".worktrees/run/12/docs/design.md", "docs/design.md"]);
    await expect(panel(page).locator('[data-part="editor-note"]')).toContainText("差分のバージョンと違う");
  });

  test("本文の地とキーワードの色は配色のトークンの値で、テーマを替えると描き直さずに変わる", async ({ page }) => {
    await open(page);
    await openList(page);
    await expect.poll(async () => (await editorColors(page)).keyword).toBe(await tokenColor(page, "--color-code-keyword"));
    const before = await editorColors(page);
    expect(before.ground).toBe(await tokenColor(page, "--color-surface"));
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "monokai"));
    const after = await editorColors(page);
    expect(after.ground).toBe(await tokenColor(page, "--color-surface"));
    expect(after.keyword).toBe(await tokenColor(page, "--color-code-keyword"));
    expect(after).not.toEqual(before);
  });
});

test.describe("スマートフォンの幅", () => {
  test.skip(({ viewport }) => viewport!.width >= 640, "640 px 未満で見る");

  test("開いているファイルが無い ?panel=editor はリポジトリのページへ移り、会話のファイルの名前から開いて「戻る」と、フォーカスがその名前へ戻る（#2656）", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, { path: `${SESSION}?panel=editor` });
    await expect(tree(page)).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
    await page.goto(SESSION);
    await openList(page);
    await panel(page).getByRole("button", { name: "戻る", exact: true }).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(page.locator("main .nd-chat-flow [data-editor-open]:focus")).toHaveCount(1);
  });
});
