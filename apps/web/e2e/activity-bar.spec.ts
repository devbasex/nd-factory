import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { paneled } from "./support/panel.ts";

// アクティビティバーとサイドバーの中身（docs/nd-factory/panel-layout.md の「アクティビティバーとサイドバー」、#2128・#2129）。
// 開閉と幅の並べ方は side-pane.spec.ts が見る

const DUMMY = "http://localhost:4174";
const A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const bar = (page: Page) => page.getByRole("toolbar", { name: "アクティビティバー" });
const icon = (page: Page, name: string) => bar(page).getByRole("button", { name, exact: true });
const side = (page: Page) => page.locator(".nd-side");
const sessions = (page: Page) => page.locator(".nd-sessions");
const soon = (page: Page) => side(page).getByText("これから作ります");
const paned = (page: Page) => page.viewportSize()!.width >= 640;
const tab = (page: Page) => page.locator('[data-layout-tab="session"]');
const dot = (page: Page) => page.locator(".nd-activity-dot");

async function axe(page: Page, at: string): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), at).toEqual([]);
}

// 検索・コマンドを開き、その名前の操作を選ぶ
async function command(page: Page, name: string): Promise<void> {
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill(name);
  await page.getByRole("option", { name, exact: true }).click();
  await expect(page.getByRole("combobox")).toHaveCount(0);
}

// 会話が 1 つだけの一覧で開く。asking なら、その会話が質問への回答を待っている（要対応）
async function openWith(page: Page, asking: boolean): Promise<void> {
  const at = new Date().toISOString();
  const world = newWorld({ session: sessionRow(asking ? { state: { kind: "asking", at }, open_questions: [`${"0".repeat(32)}-1`] } : { state: { kind: "waiting", at } }) });
  // 要対応は、承認とセッションのコンテナも読み終えてから決まる
  for (const name of ["approvals.list", "session_containers.list", "session_queues.list", "projects.list", "teams.list"]) world.replies[name] = listOf([]);
  pushLines(world, [humanLine(1)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/approvals");
  // 件数が決まるまで（読み終わるまで）待つ
  await expect(page.locator('.nd-header [data-nav="waiting"]')).toHaveAccessibleDescription(asking ? /1 件/ : /0 件/);
}

async function open(page: Page): Promise<void> {
  await page.goto(`${DUMMY}/`);
  await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
}

test.describe("左ペインを横に並べる幅", () => {
  test.skip(({ viewport }) => viewport!.width < 640, "640 px 以上だけで見る");

  test("アイコンで中身が替わり、今の中身のアイコンで畳み、もう一度で同じ幅で開く", async ({ page }) => {
    await open(page);
    const box = (await side(page).boundingBox())!;
    for (const name of ["作業場所", "検索"]) {
      await icon(page, name).click();
      await expect(soon(page)).toBeVisible();
      await expect(sessions(page)).toBeHidden();
      await expect(icon(page, name)).toHaveAttribute("aria-pressed", "true");
      await expect(bar(page).locator('[aria-pressed="true"]')).toHaveCount(1);
      // 題は、パネルの配置ではタブに、ほかの幅ではサイドバーの中に出す
      await expect(paneled(page.viewportSize()!) ? tab(page) : side(page).getByRole("heading")).toHaveText(name);
      expect((await side(page).boundingBox())!.width).toBe(box.width);
    }
    await icon(page, "検索").click();
    await expect(side(page)).toBeHidden();
    await expect(bar(page).locator('[aria-pressed="true"]')).toHaveCount(0);
    await icon(page, "検索").click();
    await expect(soon(page)).toBeVisible();
    expect((await side(page).boundingBox())!.width).toBe(box.width);
    await icon(page, "セッション").click();
    await expect(sessions(page)).toBeVisible();
    await expect(soon(page)).toHaveCount(0);
  });

  test("Ctrl B で、選んだ中身のまま開閉する", async ({ page }) => {
    await open(page);
    await icon(page, "作業場所").click();
    await expect(soon(page)).toBeVisible();
    await page.keyboard.press("Control+b");
    await expect(side(page)).toBeHidden();
    await page.keyboard.press("Control+b");
    await expect(soon(page)).toBeVisible();
  });

  test("検索・コマンドで中身を切り替え、サイドバーを畳んで開く。出している中身を選んでも畳まない", async ({ page }) => {
    await open(page);
    for (const name of ["作業場所", "検索"]) {
      await command(page, `サイドバー: ${name}`);
      await expect(icon(page, name)).toHaveAttribute("aria-pressed", "true");
      await expect(soon(page)).toBeVisible();
      await expect(sessions(page)).toBeHidden();
    }
    await command(page, "サイドバー: 検索");
    await expect(soon(page)).toBeVisible();
    await command(page, "サイドバーを畳む");
    await expect(side(page)).toBeHidden();
    await command(page, "サイドバーを開く");
    await expect(soon(page)).toBeVisible();
    // 畳んでいても、中身を選べばそれを出して開く
    await command(page, "サイドバーを畳む");
    await command(page, "サイドバー: セッション");
    await expect(sessions(page)).toBeVisible();
    // サイドバーの中から始めて見えなくなったら、フォーカスはアイコンへ移る
    await sessions(page).getByRole("link").first().focus();
    await command(page, "サイドバーを畳む");
    await expect(icon(page, "セッション")).toBeFocused();
  });

  test("要対応のセッションがある間だけ、セッションのアイコンに点を出す。畳んでも、ほかの中身でも見え、読み上げでも分かる", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWith(page, true);
    const shown = async (title: string) => {
      await expect(icon(page, "セッション").locator(".nd-activity-dot")).toBeVisible();
      await expect(dot(page)).toHaveCount(1);
      await expect(icon(page, "セッション")).toHaveAccessibleDescription(`${title} 要対応のセッションがあります`);
    };
    await shown("セッション（Ctrl B で開閉）");
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await axe(page, colorScheme);
    }
    await icon(page, "セッション").click();
    await expect(side(page)).toBeHidden();
    await shown("セッション（Ctrl B で開閉）");
    await icon(page, "作業場所").click();
    await expect(soon(page)).toBeVisible();
    await shown("セッション");
  });

  test("要対応のセッションが無ければ、点を出さない", async ({ page }) => {
    await openWith(page, false);
    await expect(icon(page, "セッション")).toBeVisible();
    await expect(dot(page)).toHaveCount(0);
    await expect(icon(page, "セッション")).toHaveAccessibleDescription("セッション（Ctrl B で開閉）");
  });

  test("矢印・Home・End でアイコンを移り、Enter と Space で選ぶ", async ({ page }) => {
    await open(page);
    await icon(page, "セッション").focus();
    await page.keyboard.press("ArrowDown");
    await expect(icon(page, "作業場所")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(icon(page, "作業場所")).toHaveAttribute("aria-pressed", "true");
    await expect(soon(page)).toBeVisible();
    await page.keyboard.press("End");
    await expect(icon(page, "設定")).toBeFocused();
    await page.keyboard.press("Home");
    await page.keyboard.press("Space");
    await expect(sessions(page)).toBeVisible();
  });

  test("アイコンに名前とツールチップがあり、どの中身でも明暗で axe の違反が無い", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page);
    const names = await bar(page).getByRole("button").evaluateAll((all) => all.map((e) => [e.getAttribute("aria-label"), e.getAttribute("title")]));
    expect(names).toEqual([
      ["セッション", "セッション（Ctrl B で開閉）"],
      ["作業場所", "作業場所"],
      ["検索", "検索"],
      ["新しいセッション", "新しいセッション"],
      ["設定", "設定"],
    ]);
    for (const name of ["セッション", "作業場所"]) {
      if (name !== "セッション") await icon(page, name).click();
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        await axe(page, `${name} ${colorScheme}`);
      }
    }
  });

  test("歯車で設定を開く。パネルの配置では会話の組のタブに、上の探す欄と左の分類を出す", async ({ page }) => {
    await open(page);
    const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
    await page.goto(`${DUMMY}${href}`);
    await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
    await icon(page, "設定").click();
    await expect(page).toHaveURL(/\/me$/);
    const search = page.getByRole("searchbox", { name: "設定を探す" });
    const sections = page.locator(".nd-settings-tabs");
    await expect(search).toBeVisible();
    await expect(sections).toBeVisible();
    if (!paneled(page.viewportSize()!)) return;
    await expect(page.locator('.dv-groupview:has([data-layout-tab="chat"]) [data-layout-tab="settings"]')).toBeVisible();
    const [top, left, rows] = [(await search.boundingBox())!, (await sections.boundingBox())!, (await page.locator('[data-panel-main="settings"] .nd-settings-items').first().boundingBox())!];
    expect(top.y + top.height).toBeLessThanOrEqual(left.y);
    expect(left.x + left.width).toBeLessThanOrEqual(rows.x);
    // 会話のタブへ移った後に押すと、開いていた項目のまま設定のタブへ戻る
    await sections.getByRole("link", { name: /^所有PC/ }).click();
    await expect(page).toHaveURL(/\/me\/machines/);
    await page.locator('[data-layout-tab="chat"]').click();
    await expect(page).toHaveURL(new RegExp(`${href}$`));
    await icon(page, "設定").click();
    await expect(page).toHaveURL(/\/me\/machines/);
  });

  test("読み直しても、選んだ中身と畳んだかが残る", async ({ page }) => {
    await open(page);
    await icon(page, "作業場所").click();
    await page.reload();
    await expect(soon(page)).toBeVisible();
    await expect(icon(page, "作業場所")).toHaveAttribute("aria-pressed", "true");
    await icon(page, "作業場所").click();
    await page.reload();
    await expect(bar(page)).toBeVisible();
    await expect(side(page)).toBeHidden();
    await page.keyboard.press("Control+b");
    await expect(soon(page)).toBeVisible();
  });
});

test.describe("パネルを別の組へ動かせる幅", () => {
  test.skip(({ viewport }) => viewport!.width < 1024, "PC の幅だけで見る");

  const menu = (page: Page) => page.locator('.dv-groupview:has([data-layout-tab="session"]) .nd-layout-menu');
  const pageGroup = (page: Page) => page.locator('.dv-groupview:has([data-layout-tab="page"])');
  const together = (page: Page) => page.locator('.dv-groupview:has([data-layout-tab="page"]):has([data-layout-tab="session"])');

  test("作業場所と検索には動かす操作を出さず、ドラッグしても動かない。セッションの一覧は今のまま動かせる", async ({ page }) => {
    await open(page);
    for (const name of ["作業場所", "検索"]) {
      await icon(page, name).click();
      await expect(tab(page)).toHaveText(name);
      await menu(page).getByRole("button").first().click();
      await expect(menu(page).locator('[data-control="close"]')).toBeVisible();
      await expect(menu(page).locator('[data-control="move-to"], [data-control^="split-"]')).toHaveCount(0);
      await page.keyboard.press("Escape");
      await tab(page).dragTo(pageGroup(page).locator(".dv-void-container"));
      await expect(together(page)).toHaveCount(0);
    }
    await icon(page, "セッション").click();
    await tab(page).dragTo(pageGroup(page).locator(".dv-void-container"));
    await expect(together(page)).toHaveCount(1);
  });

  test("動かしたセッションの一覧がほかのタブの後ろにあれば、アイコンと検索・コマンドで畳まずに見せる", async ({ page }) => {
    await open(page);
    await tab(page).dragTo(pageGroup(page).locator(".dv-void-container"));
    await expect(together(page)).toHaveCount(1);
    await page.locator('[data-layout-tab="page"]').click();
    await expect(sessions(page)).toBeHidden();
    await icon(page, "セッション").click();
    await expect(sessions(page)).toBeVisible();
    await page.locator('[data-layout-tab="page"]').click();
    await expect(sessions(page)).toBeHidden();
    await command(page, "サイドバー: セッション");
    await expect(sessions(page)).toBeVisible();
  });
});

test("スマートフォンの幅では、要対応のセッションがあっても点を出さず、検索・コマンドにサイドバーの項目を出さない", async ({ page }) => {
  test.skip(paned(page), "スマートフォンの幅だけで見る");
  await openWith(page, true);
  await expect(dot(page)).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("option", { name: "過去のセッション" })).toBeVisible();
  await expect(page.getByRole("option", { name: /サイドバー/ })).toHaveCount(0);
});

test("390 px ではアイコンの列を出さず、作業場所を選んで畳んだ値を覚えていても一覧と下端の帯を今のまま出す", async ({ page }) => {
  test.skip(paned(page), "スマートフォンの幅だけで見る");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("nd-panel-layout", JSON.stringify({ version: 3, side: { open: false, width: 300, kind: "workspace" } })));
  await open(page);
  await expect(sessions(page)).toBeVisible();
  await expect(page.locator(".nd-activity-bar")).toHaveCount(0);
  await expect(soon(page)).toBeHidden();
  await page.goto(`${DUMMY}/approvals`);
  await expect(page.locator('[data-nav="list"]')).toBeVisible();
  await expect(page.locator('[data-nav="new-session"]')).toBeVisible();
  await expect(page.locator(".nd-activity-bar")).toHaveCount(0);
});
