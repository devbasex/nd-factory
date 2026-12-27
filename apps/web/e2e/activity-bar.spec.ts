import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { openChat } from "./support/mobile-screens.ts";
import { signIn, stubNetwork } from "./support/network.ts";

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
// 会話を開いていないときの、リポジトリと検索の中身（ツリーと検索の結果は side-files.spec.ts が見る）
const files = (page: Page) => side(page).getByText(/^会話を開くと、そのセッションのリポジトリ(を|の中を)/);
const paned = (page: Page) => page.viewportSize()!.width >= 640;
// サイドバーのペイン。名前は、読み上げに残した今の中身の題
const region = (page: Page) => page.locator('.dv-groupview:has([data-layout-panel="side"])');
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

// 一覧の先頭の会話を開く
async function openTalk(page: Page, search = ""): Promise<void> {
  await open(page);
  const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
  await page.goto(`${DUMMY}${href}${search}`);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
}

test.describe("サイドバーを横に並べる幅", () => {
  test.skip(({ viewport }) => viewport!.width < 640, "640 px 以上だけで見る");

  test("アイコンで中身が替わり、今の中身のアイコンで畳み、もう一度で同じ幅で開く", async ({ page }) => {
    await open(page);
    const box = (await side(page).boundingBox())!;
    for (const name of ["リポジトリ", "検索"]) {
      await icon(page, name).click();
      await expect(files(page)).toBeVisible();
      await expect(sessions(page)).toBeHidden();
      await expect(icon(page, name)).toHaveAttribute("aria-pressed", "true");
      await expect(bar(page).locator('[aria-pressed="true"]')).toHaveCount(1);
      await expect(region(page)).toHaveAccessibleName(name);
      expect((await side(page).boundingBox())!.width).toBe(box.width);
    }
    await icon(page, "検索").click();
    await expect(side(page)).toBeHidden();
    await expect(bar(page).locator('[aria-pressed="true"]')).toHaveCount(0);
    await icon(page, "検索").click();
    await expect(files(page)).toBeVisible();
    expect((await side(page).boundingBox())!.width).toBe(box.width);
    await icon(page, "セッション").click();
    await expect(sessions(page)).toBeVisible();
    await expect(files(page)).toHaveCount(0);
  });

  test("Ctrl B で、選んだ中身のまま開閉する", async ({ page }) => {
    await open(page);
    await icon(page, "リポジトリ").click();
    await expect(files(page)).toBeVisible();
    await page.keyboard.press("Control+b");
    await expect(side(page)).toBeHidden();
    await page.keyboard.press("Control+b");
    await expect(files(page)).toBeVisible();
    // サイドバーの中から畳むと、フォーカスはアイコンへ移る
    await side(page).getByRole("button").first().focus();
    await page.keyboard.press("Control+b");
    await expect(side(page)).toBeHidden();
    await expect(icon(page, "リポジトリ")).toBeFocused();
  });

  for (const locale of ["ja-JP", "en-US"] as const) for (const width of [1280, 800]) {
    test.describe(`${locale} の ${width} px`, () => {
      test.use({ locale, viewport: { width, height: 800 } });

      test("どの中身でも、サイドバーにタブの列・「×」・「⋯」が無く、中身がペインの上端から始まり、題を読み上げの領域の名前に残す。明暗で axe の違反が無い", async ({ page }, testInfo) => {
        test.skip(testInfo.project.name !== "desktop", "幅は中で決める");
        // 5 つの中身を明暗で検査する
        test.setTimeout(90_000);
        await page.emulateMedia({ reducedMotion: "reduce" });
        await open(page);
        const names = locale === "ja-JP" ? ["セッション", "承認待ち・問い合わせ", "リポジトリ", "検索", "文書"] : ["Sessions", "Waiting for you", "Repositories", "Search", "Documents"];
        const icons = page.locator(".nd-activity-bar button[aria-pressed]");
        await expect(icons).toHaveCount(names.length);
        for (const [i, name] of names.entries()) {
          if (i > 0) await icons.nth(i).click();
          await expect(icons.nth(i)).toHaveAttribute("aria-pressed", "true");
          await expect(page.getByRole("region", { name, exact: true }).locator("#side")).toBeVisible();
          for (const colorScheme of ["light", "dark"] as const) {
            await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
            for (const part of [".dv-tabs-and-actions-container", ".dv-tab", ".dv-default-tab-action", ".nd-layout-menu"]) await expect(region(page).locator(part).filter({ visible: true }), `${name} ${part}`).toHaveCount(0);
            const [header, pane, body] = [(await page.locator(".nd-header").boundingBox())!, (await region(page).boundingBox())!, (await side(page).boundingBox())!];
            expect([pane.y, body.y, body.height], name).toEqual([header.y + header.height, pane.y, pane.height]);
            await axe(page, `${name} ${colorScheme}`);
          }
        }
        // 会話のペインのタブの列は残る
        await expect(page.locator(".nd-panels .dv-tabs-and-actions-container").filter({ visible: true })).toHaveCount(1);
      });
    });
  }

  test("タブの列を出し、サイドバーを最大化した前の配置を覚えていても、読み直すと列が出ず、ほかのペインも見える", async ({ page }) => {
    await openTalk(page);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("nd-panel-layout"))).toContain('"grid"');
    await page.evaluate(() => {
      type Leaf = { data: { id: string; hideHeader?: boolean } };
      const kept = JSON.parse(localStorage.getItem("nd-panel-layout")!) as Record<string, { grid: { root: { data: Leaf[] }; maximizedNode?: object } }>;
      for (const form of ["desktop", "tablet"]) {
        const grid = kept[form]?.grid;
        if (grid === undefined) continue;
        for (const { data } of grid.root.data) delete data.hideHeader;
        grid.maximizedNode = { location: [grid.root.data.findIndex(({ data }) => data.id === "side")] };
      }
      localStorage.setItem("nd-panel-layout", JSON.stringify(kept));
    });
    await page.reload();
    await expect(sessions(page)).toBeVisible();
    await expect(page.locator(".nd-panels main")).toBeVisible();
    await expect(region(page).locator(".dv-tabs-and-actions-container")).toBeHidden();
    expect((await side(page).boundingBox())!.y).toBe((await region(page).boundingBox())!.y);
  });

  test("検索・コマンドで中身を切り替え、サイドバーを畳んで開く。出している中身を選んでも畳まない", async ({ page }) => {
    await open(page);
    for (const name of ["リポジトリ", "検索"]) {
      await command(page, `サイドバー: ${name}`);
      await expect(icon(page, name)).toHaveAttribute("aria-pressed", "true");
      await expect(files(page)).toBeVisible();
      await expect(sessions(page)).toBeHidden();
    }
    await command(page, "サイドバー: 検索");
    await expect(files(page)).toBeVisible();
    await command(page, "サイドバーを畳む");
    await expect(side(page)).toBeHidden();
    await command(page, "サイドバーを開く");
    await expect(files(page)).toBeVisible();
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
    await icon(page, "リポジトリ").click();
    await expect(side(page)).toHaveAttribute("data-kind", "workspace");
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
    await expect(icon(page, "リポジトリ")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(icon(page, "リポジトリ")).toHaveAttribute("aria-pressed", "true");
    await expect(files(page)).toBeVisible();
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
      ["リポジトリ", "リポジトリ"],
      ["検索", "検索"],
      ["文書", "文書"],
      ["新しいセッション", "新しいセッション"],
      // 見本のデータには要対応が 1 件ある
      ["アカウントと設定 要対応 1 件", "アカウントと設定 要対応 1 件"],
    ]);
    for (const name of ["セッション", "承認待ち・問い合わせ", "リポジトリ", "文書"]) {
      if (name !== "セッション") await icon(page, name).click();
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        await axe(page, `${name} ${colorScheme}`);
      }
    }
  });

  test("人のマークのメニューから設定を開く。会話のペインのタブに、上の探す欄と、広ければ左に、狭ければ上に分類を出す", async ({ page }) => {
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
    await icon(page, "リポジトリ").click();
    await page.reload();
    await expect(files(page)).toBeVisible();
    await expect(icon(page, "リポジトリ")).toHaveAttribute("aria-pressed", "true");
    await icon(page, "リポジトリ").click();
    await page.reload();
    await expect(bar(page)).toBeVisible();
    await expect(side(page)).toBeHidden();
    await page.keyboard.press("Control+b");
    await expect(files(page)).toBeVisible();
  });
});

test.describe("パネルを別の組へ動かせる幅では、サイドバーを固定する", () => {
  test.skip(({ viewport }) => viewport!.width < 1024, "PC の幅だけで見る");

  const chatTab = (page: Page) => page.locator('.dv-tab:has([data-layout-tab="chat"])');
  const chatGroup = (page: Page) => page.locator('.dv-groupview:has([data-layout-tab="chat"])');
  const settingsTab = (page: Page) => page.locator('.dv-tab:has([data-layout-panel="settings"])');
  const zone = (page: Page) => page.locator(".dv-drop-target-dropzone");
  // 左から右への組と、中のタブのパネル
  const shape = (page: Page) =>
    page.locator(".dv-groupview").evaluateAll((groups) =>
      groups
        .filter((group) => group.getBoundingClientRect().width > 0)
        .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x)
        .map((group) => [...group.querySelectorAll("[data-layout-panel]")].map((e) => e.getAttribute("data-layout-panel"))),
    );
  const menu = (group: Locator) => group.locator(".nd-layout-menu > .nd-menu-button");

  // from を to の上（x と y は左上の端からの割合）まで運ぶ。離す前に落とす所の枠を見る
  async function carry(page: Page, from: Locator, to: Locator, x = 0.5, y = 0.5): Promise<void> {
    await from.hover();
    await page.mouse.down();
    const box = (await to.boundingBox())!;
    for (const dx of [-4, 0, 4]) await page.mouse.move(box.x + box.width * x + dx, box.y + box.height * y);
  }

  test("「初めの配置に戻す」を、ほかのペインの「⋯」と検索・コマンドから、キーボードだけで選べる", async ({ page }) => {
    await openTalk(page, "?panel=queue");
    const before = await shape(page);
    const progress = page.locator('.dv-groupview:has([data-layout-tab="progress"])');
    const toMain = async () => {
      await menu(progress).click();
      await progress.locator('[data-control="move-to-main"]').click();
      await expect.poll(() => shape(page)).not.toEqual(before);
    };
    await toMain();
    await menu(chatGroup(page)).focus();
    await page.keyboard.press("Enter");
    const reset = chatGroup(page).locator('[data-control="reset"]');
    await expect(reset).toBeVisible();
    await page.keyboard.press("End");
    await expect(reset).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => shape(page)).toEqual(before);
    await toMain();
    await page.keyboard.press("Control+k");
    await page.keyboard.type("初めの配置に戻す");
    await expect(page.getByRole("option", { name: "初めの配置に戻す" })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect.poll(() => shape(page)).toEqual(before);
  });

  test("ほかの種類は、サイドバーへ落とせず、落とす所の枠も行き先の項目も出さない", async ({ page }) => {
    await openTalk(page);
    await openSettings(page);
    await expect(settingsTab(page)).toBeVisible();
    const before = await shape(page);
    for (const other of [chatTab(page), settingsTab(page)]) {
      // 真ん中と、ほかのペインならタブの列のある上端
      for (const y of [0.5, 0.01]) {
        await carry(page, other, side(page), 0.5, y);
        await expect(zone(page)).toHaveCount(0);
        await page.mouse.up();
        expect(await shape(page)).toEqual(before);
      }
    }
    await menu(chatGroup(page)).click();
    await expect(chatGroup(page).locator('[data-control="maximize"]')).toBeVisible();
    await expect(chatGroup(page).locator('[data-control^="move-to-"]')).toHaveText(["サブペインへ移す", "ターミナルペインへ移す"]);
    await page.keyboard.press("Escape");
    // 同じ運び方で、会話のペインの端なら枠が出る
    await carry(page, chatTab(page), chatGroup(page).locator(".dv-content-container"), 0.95);
    await expect(zone(page)).toHaveCount(1);
    await page.mouse.up();
  });

  for (const [label, search] of [["進捗を閉じて", ""], ["進捗を開いて", "?panel=queue"]] as const) test(`${label}中身を動かした前の配置を覚えていても、読み直すとその中身がサイドバーに出て、会話のタブと組の幅が残る`, async ({ page }) => {
    await openTalk(page, search);
    const before = await shape(page);
    const widths = () => page.locator(".dv-groupview").evaluateAll((groups) => groups.map((group) => group.getBoundingClientRect().width).filter((width) => width > 0).sort());
    const width = await widths();
    const url = page.url();
    // セッションの一覧を会話のペインの選んでいるタブに、承認待ちの一覧を会話の右の組に動かした、前の版（4）の配置
    await page.evaluate(() => {
      type Leaf = { type: string; size: number; data: { id: string; views: string[]; activeView: string } };
      const kept = JSON.parse(localStorage.getItem("nd-panel-layout")!) as { version: number; desktop: { grid: { root: { data: Leaf[] } }; panels: Record<string, object> } };
      const { grid, panels } = kept.desktop;
      const at = grid.root.data.findIndex((leaf) => leaf.data.views.some((id) => id.startsWith("chat:")));
      const talk = grid.root.data[at]!;
      talk.data.views.push("session");
      talk.data.activeView = "session";
      talk.size -= 200;
      grid.root.data.splice(at + 1, 0, { type: "leaf", size: 200, data: { id: "moved", views: ["approvals"], activeView: "approvals" } });
      for (const id of ["session", "approvals"]) panels[id] = { id, contentComponent: id, minimumWidth: 200 };
      kept.version = 4;
      localStorage.setItem("nd-panel-layout", JSON.stringify(kept));
    });
    await page.reload();
    await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
    await expect(side(page).locator(".nd-sessions")).toBeVisible();
    await expect(region(page)).toHaveAccessibleName("セッション");
    expect(await shape(page)).toEqual(before);
    expect(await widths()).toEqual(width);
    await expect(page).toHaveURL(url);
    await icon(page, "承認待ち・問い合わせ").click();
    await expect(side(page).locator('[data-section="waiting"]')).toBeVisible();
    await expect(region(page)).toHaveAccessibleName("承認待ち・問い合わせ");
  });

  test("ほかの組を最大化していても、アイコンは畳まずにサイドバーを見せ、もう一度押すと畳む", async ({ page }) => {
    await openTalk(page);
    await menu(chatGroup(page)).click();
    await chatGroup(page).locator('[data-control="maximize"]').click();
    await expect(sessions(page)).not.toBeInViewport();
    await icon(page, "セッション").click();
    await expect(sessions(page)).toBeInViewport();
    await icon(page, "セッション").click();
    await expect(side(page)).toBeHidden();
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

  test("アイコンの列が無く、下端の帯に「セッション」「リポジトリ」「新しいセッション」がある。リポジトリを選んで畳んだ値を覚えていても一覧を出す", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("nd-panel-layout", JSON.stringify({ version: 3, side: { open: false, width: 300, kind: "workspace" } })));
    await open(page);
    await expect(page.locator(".nd-activity-bar")).toHaveCount(0);
    for (const item of [band(page, "セッション"), band(page, "リポジトリ"), add(page)]) {
      await expect(item).toBeVisible();
      const box = (await item.boundingBox())!;
      expect(box.y + box.height).toBe(844);
    }
    await expect(band(page, "セッション")).toHaveAttribute("aria-current", "page");
    expect(await fits(page)).toBe(true);
    // 会話などのほかのページでは、どの項目にも印を付けない
    await page.goto(`${DUMMY}/approvals`);
    await expect(band(page, "リポジトリ")).toBeVisible();
    await expect(page.locator(".nd-band [aria-current]")).toHaveCount(0);
    await expect(page.locator(".nd-activity-bar")).toHaveCount(0);
  });

  for (const [locale, names] of [["ja-JP", ["セッション", "リポジトリ"]], ["en-US", ["Sessions", "Repositories"]]] as const) test.describe(`360 px（${locale}）`, () => {
    test.use({ locale, viewport: { width: 360, height: 780 } });

    test("下端の帯の名前が、どれも 1 行に収まり、横にはみ出さない", async ({ page }) => {
      await page.goto(`${DUMMY}/approvals`);
      for (const name of names) {
        const label = band(page, name).locator("span");
        await expect(label).toBeVisible();
        const { lines, cut } = await label.evaluate((e) => {
          const range = document.createRange();
          range.selectNodeContents(e);
          return { lines: new Set([...range.getClientRects()].map(({ top }) => top)).size, cut: e.scrollWidth > e.clientWidth + 1 };
        });
        expect({ lines, cut }, name).toEqual({ lines: 1, cut: false });
      }
      expect(await fits(page)).toBe(true);
    });
  });

  test("「リポジトリ」を 1 つで開き、読み直しても残り、「セッション」で一覧へ戻る", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${DUMMY}/approvals`);
    await band(page, "リポジトリ").click();
    const opened = async () => {
      await expect(page.getByRole("heading", { level: 1, name: "リポジトリ" })).toBeVisible();
      await expect(page.locator("main").getByText("会話を開くと、そのセッションのリポジトリを出します")).toBeVisible();
      await expect(sessions(page)).toBeHidden();
      await expect(page.locator(".nd-band [aria-current]")).toHaveCount(1);
      await expect(band(page, "リポジトリ")).toHaveAttribute("aria-current", "page");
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
    await expect(page.getByRole("heading", { name: "リポジトリ" })).toHaveCount(0);
    await expect(band(page, "セッション")).toHaveAttribute("aria-current", "page");
    await expect(band(page, "リポジトリ")).not.toHaveAttribute("aria-current");
  });

  test("会話では、帯が入力欄に重ならず、横にはみ出さない。会話の横のパネルを開いている間は隠す", async ({ page }) => {
    await openChat(page);
    const composer = page.locator(".nd-composer-box");
    await expect(composer).toBeVisible();
    const [field, item] = [(await composer.boundingBox())!, (await band(page, "リポジトリ").boundingBox())!];
    expect(field.y + field.height).toBeLessThanOrEqual(item.y + 1);
    expect(await fits(page)).toBe(true);
    const url = new URL(page.url());
    url.searchParams.set("panel", "queue");
    await page.goto(url.href);
    await expect(page.locator(".nd-panel")).toBeVisible();
    for (const hidden of [band(page, "セッション"), band(page, "リポジトリ"), add(page)]) await expect(hidden).toBeHidden();
  });

  test("高さが低ければ、帯をヘッダーに並べ、横にはみ出さない", async ({ page }) => {
    await page.setViewportSize({ width: 568, height: 320 });
    await open(page);
    const header = (await page.locator(".nd-header").boundingBox())!;
    for (const item of [band(page, "セッション"), band(page, "リポジトリ"), add(page)]) {
      const box = (await item.boundingBox())!;
      expect([box.width, box.height].every((size) => size >= 44)).toBe(true);
      expect(box.y).toBeGreaterThanOrEqual(header.y);
      expect(box.y + box.height).toBeLessThanOrEqual(header.y + header.height);
    }
    expect(await fits(page)).toBe(true);
  });
});
