import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { openChat } from "./support/mobile-screens.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { paneled } from "./support/panel.ts";

// アクティビティバーとサイドバーの中身（docs/nd-factory/panel-layout.md の「アクティビティバーとサイドバー」、#2128・#2129・#2088）。
// 開閉と幅の並べ方は side-pane.spec.ts が見る

const DUMMY = "http://localhost:4174";
const A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const bar = (page: Page) => page.getByRole("toolbar", { name: "アクティビティバー" });
const icon = (page: Page, name: string) => bar(page).getByRole("button", { name, exact: true });
const mark = (page: Page) => bar(page).getByRole("button", { name: /^アカウントと設定/ });
async function openSettings(page: Page): Promise<void> {
  await mark(page).click();
  await bar(page).getByRole("link", { name: /^設定/ }).click();
}
const side = (page: Page) => page.locator("#side");
const sessions = (page: Page) => page.locator(".nd-sessions");
const soon = (page: Page) => side(page).getByText("これから作ります");
const paned = (page: Page) => page.viewportSize()!.width >= 640;
const tab = (page: Page) => page.locator('[data-layout-panel="side"]');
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
  // チームが無いと「/」はチームを作るダイアログを出すので、会話の URL で開く
  await signIn(page, urlOf());
  // 件数が決まるまで（読み終わるまで）待つ
  await expect(page.locator('.nd-header [data-nav="waiting"]')).toHaveAccessibleDescription(asking ? /1 件/ : /0 件/);
}

async function open(page: Page): Promise<void> {
  await page.goto(`${DUMMY}/`);
  await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
}

test.describe("サイドバーを横に並べる幅", () => {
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
    await expect(icon(page, "承認待ち・問い合わせ")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(icon(page, "作業場所")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(icon(page, "作業場所")).toHaveAttribute("aria-pressed", "true");
    await expect(soon(page)).toBeVisible();
    await page.keyboard.press("End");
    await expect(mark(page)).toBeFocused();
    await page.keyboard.press("Home");
    await page.keyboard.press("Space");
    await expect(sessions(page)).toBeVisible();
  });

  test("アイコンに名前とツールチップがあり、どの中身でも明暗で axe の違反が無い", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page);
    const names = await bar(page).getByRole("button").evaluateAll((all) => all.map((e) => [e.getAttribute("aria-label") ?? e.querySelector(".nd-waiting-name, .nd-visually-hidden")?.textContent, e.getAttribute("title")]));
    expect(names).toEqual([
      ["セッション", "セッション（Ctrl B で開閉）"],
      ["承認待ち・問い合わせ", "承認待ち・問い合わせ"],
      ["作業場所", "作業場所"],
      ["検索", "検索"],
      ["新しいセッション", "新しいセッション"],
      // 見本のデータには要対応が 1 件ある
      ["アカウントと設定 要対応 1 件", "アカウントと設定 要対応 1 件"],
    ]);
    for (const name of ["セッション", "承認待ち・問い合わせ", "作業場所"]) {
      if (name !== "セッション") await icon(page, name).click();
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        await axe(page, `${name} ${colorScheme}`);
      }
    }
  });

  test("人のマークのメニューから設定を開く。会話の組のタブに、上の探す欄と、広ければ左に、狭ければ上に分類を出す", async ({ page }) => {
    await open(page);
    const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
    await page.goto(`${DUMMY}${href}`);
    await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
    await openSettings(page);
    await expect(page).toHaveURL(/\/me$/);
    const search = page.getByRole("searchbox", { name: "設定を探す" });
    const sections = page.locator(".nd-settings-tabs");
    await expect(search).toBeVisible();
    await expect(sections).toBeVisible();
    await expect(page.locator('.dv-groupview:has([data-layout-tab="chat"]) [data-layout-tab="settings"]')).toBeVisible();
    const [top, left, rows] = [(await search.boundingBox())!, (await sections.boundingBox())!, (await page.locator('[data-panel-main="settings"] .nd-settings-items').first().boundingBox())!];
    expect(top.y + top.height).toBeLessThanOrEqual(left.y);
    // 2 列の形の組は狭いので、分類を項目の上に並べる
    if (page.viewportSize()!.width >= 1024) expect(left.x + left.width).toBeLessThanOrEqual(rows.x);
    else expect(left.y + left.height).toBeLessThanOrEqual(rows.y);
    // 会話のタブへ移った後に押すと、開いていた項目のまま設定のタブへ戻る
    await sections.getByRole("link", { name: /^所有PC/ }).click();
    await expect(page).toHaveURL(/\/me\/machines/);
    await page.locator('[data-layout-tab="chat"]').click();
    await expect(page).toHaveURL(new RegExp(`${href}$`));
    await openSettings(page);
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

  const NAMES = { session: "セッション", approvals: "承認待ち・問い合わせ", workspace: "作業場所", search: "検索" } as const;
  type Kind = keyof typeof NAMES;
  const KINDS = Object.keys(NAMES) as Kind[];
  // サイドバーの組は、いつも 1 つだけのタブ（data-layout-panel="side"）を持つ
  const sideGroup = (page: Page) => page.locator('.dv-groupview:has([data-layout-panel="side"])');
  const movedTab = (page: Page, kind: string) => page.locator(`.dv-tab:has([data-layout-panel="${kind}"])`);
  const groupOf = (page: Page, kind: string) => page.locator(`.dv-groupview:has([data-layout-panel="${kind}"])`);
  const body = (page: Page, kind: Kind) => page.locator(`.dv-groupview .nd-side[data-kind="${kind}"]:not(#side)`);
  const empty = (page: Page) => side(page).getByText("中身がありません");

  async function choose(page: Page, group: ReturnType<typeof sideGroup>, control: string): Promise<void> {
    await group.locator(".nd-layout-menu > .nd-menu-button").click();
    await group.locator(`[data-control="${control}"]`).click();
  }
  // サイドバーの中身を、「⋯」の「独立したパネルにする」で順にすべて動かす
  async function detachAll(page: Page): Promise<void> {
    for (const kind of KINDS) {
      await expect(tab(page)).toHaveText(NAMES[kind]);
      await choose(page, sideGroup(page), "detach");
      await expect(movedTab(page, kind)).toHaveCount(1);
    }
    await expect(empty(page)).toBeVisible();
  }
  // どの中身も別の組に無く、アイコンでサイドバーに出せる
  async function expectAllInSide(page: Page): Promise<void> {
    for (const kind of KINDS) await expect(movedTab(page, kind)).toHaveCount(0);
    for (const kind of [...KINDS].reverse()) {
      if ((await icon(page, NAMES[kind]).getAttribute("aria-pressed")) !== "true") await icon(page, NAMES[kind]).click();
      await expect(tab(page)).toHaveText(NAMES[kind]);
      await expect(side(page)).toHaveAttribute("data-kind", kind);
    }
    await expect(sessions(page)).toBeVisible();
  }

  test("「独立したパネルにする」で中身を右へ動かすとサイドバーは残りを出し、アイコンでそのタブへ移り、「サイドバーへ戻す」で戻る", async ({ page }) => {
    await open(page);
    await choose(page, sideGroup(page), "detach");
    // 会話の組の右に分かれ、サイドバーには残りの中身が出る
    await expect(body(page, "session").locator(".nd-sessions")).toBeVisible();
    expect((await groupOf(page, "session").boundingBox())!.x).toBeGreaterThan((await groupOf(page, "page").boundingBox())!.x);
    await expect(tab(page)).toHaveText("承認待ち・問い合わせ");
    await expect(side(page).locator('[data-section="waiting"]')).toBeVisible();
    await expect(icon(page, "承認待ち・問い合わせ")).toHaveAttribute("aria-pressed", "true");
    await expect(icon(page, "セッション")).toHaveAttribute("aria-pressed", "false");
    // 動かした中身のアイコンは、サイドバーを替えずにそのタブへフォーカスを移す。検索・コマンドでも同じ
    await icon(page, "セッション").click();
    await expect(movedTab(page, "session")).toBeFocused();
    await icon(page, "検索").click();
    await expect(tab(page)).toHaveText("検索");
    await command(page, "サイドバー: セッション");
    await expect(movedTab(page, "session")).toBeFocused();
    await expect(tab(page)).toHaveText("検索");
    // 残りの中身のアイコンは、もう一度押すと畳む
    await icon(page, "検索").click();
    await expect(side(page)).toBeHidden();
    // 畳んでいても、戻すと開いて出す
    await choose(page, groupOf(page, "session"), "return-side");
    await expect(movedTab(page, "session")).toHaveCount(0);
    await expect(tab(page)).toHaveText("セッション");
    await expect(side(page).locator(".nd-sessions")).toBeVisible();
    await expect(icon(page, "セッション")).toBeFocused();
  });

  test("動かした中身がほかのタブか最大化した組の後ろにあっても、アイコンで見せる", async ({ page }) => {
    await open(page);
    const before = (await groupOf(page, "page").boundingBox())!.width;
    await tab(page).dragTo(groupOf(page, "page").locator(".dv-void-container"));
    await expect(groupOf(page, "page").locator('[data-layout-panel="session"]')).toHaveCount(1);
    // タブとして足しても、行き先の組の幅は変わらない
    expect((await groupOf(page, "page").boundingBox())!.width).toBe(before);
    await movedTab(page, "page").click();
    await expect(sessions(page)).toBeHidden();
    await icon(page, "セッション").click();
    await expect(sessions(page)).toBeVisible();
    await choose(page, sideGroup(page), "maximize");
    // 最大化の間、ほかの組は幅が 0 になる
    const width = async () => (await groupOf(page, "session").boundingBox())?.width ?? 0;
    await expect.poll(width).toBe(0);
    await icon(page, "セッション").click();
    await expect.poll(width).toBeGreaterThan(0);
    // 動かしたタブを閉じると、サイドバーで選べるようになる
    await choose(page, groupOf(page, "session"), "close");
    await expectAllInSide(page);
  });

  test("題をドラッグして動かし、サイドバーへ落とすと戻る。読み直しても、動かした形が残る", async ({ page }) => {
    await open(page);
    await icon(page, "検索").click();
    const content = groupOf(page, "page").locator(".dv-content-container");
    const box = (await content.boundingBox())!;
    await tab(page).dragTo(content, { targetPosition: { x: box.width - 8, y: box.height / 2 } });
    await expect(body(page, "search")).toBeVisible();
    await expect(tab(page)).toHaveText("セッション");
    const shape = () => page.locator(".dv-groupview").evaluateAll((groups) => groups.map((group) => [...group.querySelectorAll("[data-layout-panel]")].map((e) => e.getAttribute("data-layout-panel"))).sort());
    const before = await shape();
    expect(before).toContainEqual(["search"]);
    await page.reload();
    await expect(body(page, "search")).toBeVisible();
    await expect(sessions(page)).toBeVisible();
    expect(await shape()).toEqual(before);
    await icon(page, "検索").click();
    await expect(movedTab(page, "search")).toBeFocused();
    await movedTab(page, "search").dragTo(side(page));
    await expect(movedTab(page, "search")).toHaveCount(0);
    await expect(tab(page)).toHaveText("検索");
    await expectAllInSide(page);
  });

  test("窓を 1024 px より狭めると、動かした中身もサイドバーに出し、広げると動かした所へ戻る", async ({ page }, testInfo) => {
    await open(page);
    await choose(page, sideGroup(page), "detach");
    await expect(body(page, "session").locator(".nd-sessions")).toBeVisible();
    await testInfo.attach("moved-1280", { body: await page.screenshot(), contentType: "image/png" });
    await page.setViewportSize({ width: 800, height: 800 });
    await expect(side(page).locator(".nd-sessions")).toBeVisible();
    await expect(icon(page, "セッション")).toHaveAttribute("aria-pressed", "true");
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(body(page, "session").locator(".nd-sessions")).toBeVisible();
    await expect(tab(page)).toHaveText("承認待ち・問い合わせ");
  });

  test("すべて動かすと「中身がありません」を出し、「サイドバーへ戻す」と「初めの配置に戻す」のどちらでもすべて戻る", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page);
    await detachAll(page);
    await expect(bar(page).locator('[aria-pressed="true"]')).toHaveCount(0);
    await axe(page, "すべて動かした後");
    await page.reload();
    await expect(empty(page)).toBeVisible();
    await side(page).getByRole("button", { name: "サイドバーへ戻す" }).click();
    await expect(empty(page)).toHaveCount(0);
    await expectAllInSide(page);
    await detachAll(page);
    await choose(page, sideGroup(page), "reset");
    await expect(empty(page)).toHaveCount(0);
    await expectAllInSide(page);
  });

  test("サイドバーの中身でない種類は、サイドバーへ落とせず、落とす所の枠も出さない", async ({ page }) => {
    await open(page);
    const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
    await page.goto(`${DUMMY}${href}`);
    await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
    await openSettings(page);
    await icon(page, "検索").click();
    await choose(page, sideGroup(page), "detach");
    await expect(movedTab(page, "search")).toHaveCount(1);
    const zone = sideGroup(page).locator(".dv-drop-target-dropzone");
    // タブを、サイドバーの中身とタブの列の上まで運ぶ。離す前に落とす所の枠を見る
    const carry = async (from: ReturnType<typeof movedTab>, to: ReturnType<typeof side>) => {
      await from.hover();
      await page.mouse.down();
      const box = (await to.boundingBox())!;
      for (const dx of [-4, 0, 4]) await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2);
    };
    const others = [page.locator('.dv-tab:has([data-layout-tab="chat"])'), movedTab(page, "settings")];
    for (const other of others) {
      for (const target of [side(page), sideGroup(page).locator(".dv-void-container")]) {
        await carry(other, target);
        await expect(zone).toHaveCount(0);
        await page.mouse.up();
        await expect(sideGroup(page).locator(".dv-tab")).toHaveCount(1);
        await expect(sideGroup(page).locator('[data-layout-panel="side"]')).toHaveCount(1);
        await expect(other).toHaveCount(1);
      }
    }
    // ほかの組の「⋯」にも、サイドバーへの移動を出さない
    const settings = groupOf(page, "settings");
    await settings.locator(".nd-layout-menu > .nd-menu-button").click();
    await expect(settings.locator('[data-control="maximize"]')).toBeVisible();
    await expect(settings.locator('[data-control="move-to"]', { hasText: "セッション へ移動" })).toHaveCount(0);
    await expect(settings.locator('[data-control="return-side"]')).toHaveCount(0);
    await page.keyboard.press("Escape");
    // 動かした中身なら、同じ運び方で枠が出て、落とすと戻る
    await carry(movedTab(page, "search"), side(page));
    await expect(zone).toHaveCount(1);
    await page.mouse.up();
    await expect(movedTab(page, "search")).toHaveCount(0);
    await expect(tab(page)).toHaveText("検索");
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

test.describe("390 px の下端の帯", () => {
  test.skip(({ viewport }) => viewport!.width >= 640, "スマートフォンの幅だけで見る");
  test.use({ viewport: { width: 390, height: 844 } });

  const band = (page: Page, name: string) => page.locator(".nd-band").getByRole("link", { name, exact: true });
  const add = (page: Page) => page.locator(".nd-band").getByRole("button", { name: "新しいセッション" });
  const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

  test("アイコンの列が無く、下端の帯に「セッション」「作業場所」「新しいセッション」がある。作業場所を選んで畳んだ値を覚えていても一覧を出す", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("nd-panel-layout", JSON.stringify({ version: 3, side: { open: false, width: 300, kind: "workspace" } })));
    await open(page);
    await expect(page.locator(".nd-activity-bar")).toHaveCount(0);
    for (const item of [band(page, "セッション"), band(page, "作業場所"), add(page)]) {
      await expect(item).toBeVisible();
      const box = (await item.boundingBox())!;
      expect(box.y + box.height).toBe(844);
    }
    await expect(band(page, "セッション")).toHaveAttribute("aria-current", "page");
    expect(await fits(page)).toBe(true);
    // 会話などのほかのページでは、どの項目にも印を付けない
    await page.goto(`${DUMMY}/approvals`);
    await expect(band(page, "作業場所")).toBeVisible();
    await expect(page.locator(".nd-band [aria-current]")).toHaveCount(0);
    await expect(page.locator(".nd-activity-bar")).toHaveCount(0);
  });

  test("「作業場所」を 1 つで開き、読み直しても残り、「セッション」で一覧へ戻る", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${DUMMY}/approvals`);
    await band(page, "作業場所").click();
    const opened = async () => {
      await expect(page.getByRole("heading", { level: 1, name: "作業場所" })).toBeVisible();
      await expect(page.locator("main").getByText("これから作ります")).toBeVisible();
      await expect(sessions(page)).toBeHidden();
      await expect(page.locator(".nd-band [aria-current]")).toHaveCount(1);
      await expect(band(page, "作業場所")).toHaveAttribute("aria-current", "page");
    };
    await opened();
    expect(await fits(page)).toBe(true);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await axe(page, colorScheme);
    }
    await page.reload();
    await opened();
    await band(page, "セッション").click();
    await expect(sessions(page)).toBeVisible();
    await expect(page.getByRole("heading", { name: "作業場所" })).toHaveCount(0);
    await expect(band(page, "セッション")).toHaveAttribute("aria-current", "page");
    await expect(band(page, "作業場所")).not.toHaveAttribute("aria-current");
  });

  test("会話では、帯が入力欄に重ならず、横にはみ出さない。会話の横のパネルを開いている間は隠す", async ({ page }) => {
    await openChat(page);
    const composer = page.locator(".nd-composer-box");
    await expect(composer).toBeVisible();
    const [field, item] = [(await composer.boundingBox())!, (await band(page, "作業場所").boundingBox())!];
    expect(field.y + field.height).toBeLessThanOrEqual(item.y + 1);
    expect(await fits(page)).toBe(true);
    const url = new URL(page.url());
    url.searchParams.set("panel", "queue");
    await page.goto(url.href);
    await expect(page.locator(".nd-panel")).toBeVisible();
    for (const hidden of [band(page, "セッション"), band(page, "作業場所"), add(page)]) await expect(hidden).toBeHidden();
  });

  test("高さが低ければ、帯をヘッダーに並べ、横にはみ出さない", async ({ page }) => {
    await page.setViewportSize({ width: 568, height: 320 });
    await open(page);
    const header = (await page.locator(".nd-header").boundingBox())!;
    for (const item of [band(page, "セッション"), band(page, "作業場所"), add(page)]) {
      const box = (await item.boundingBox())!;
      expect([box.width, box.height].every((size) => size >= 44)).toBe(true);
      expect(box.y).toBeGreaterThanOrEqual(header.y);
      expect(box.y + box.height).toBeLessThanOrEqual(header.y + header.height);
    }
    expect(await fits(page)).toBe(true);
  });
});
