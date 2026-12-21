import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

// パネルの配置の初めの配置（docs/nd-factory/panel-layout.md、#1642）。1024 px 以上では、左ペイン・会話・進捗を
// Dockview の 3 つのパネルに描き、パネルの間の線を今のトークンの色にする。1024 px 未満は今の並びのまま

const DUMMY = "http://localhost:4174";
// スクリプトと CSS を自分のオリジンだけに限る CSP。パネルの配置が、これを緩めずに動くかを見る
const STRICT_CSP = "script-src 'self'; style-src 'self'";
// 線の色のトークン（ui/tokens.json・ui/tokens.dark.json の color.border）
const BORDER = { light: "rgb(226, 223, 212)", dark: "rgb(63, 62, 58)" } as const;

// Dockview のパネルの組のうち、中に置いた描き先の種類（screens/frame/panel-hosts.tsx の data-panel-host）
const groupKinds = (page: Page) => page.locator(".nd-panels .dv-groupview [data-panel-host]").evaluateAll((hosts) => hosts.map((host) => host.getAttribute("data-panel-host")));

async function openConversation(page: Page): Promise<void> {
  await page.goto(`${DUMMY}/`);
  const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
  await page.goto(`${DUMMY}${href}?panel=queue`);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
  await expect(page.locator(".nd-panel")).toBeVisible();
}

test.describe("パネルの配置で描く幅", () => {
  test.skip(({ viewport }) => viewport!.width !== 1280, "PC の幅だけで見る");

  for (const width of [1024, 1280]) {
    test(`${width} px で、左ペイン・会話・進捗を Dockview の 3 つのパネルに左から並べ、タブの列と境目を出す`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await openConversation(page);
      expect(await groupKinds(page)).toEqual(["session", "chat", "progress"]);
      // 中身は、それぞれのパネルの中にある
      for (const [kind, selector] of [["session", "#side"], ["chat", "main"], ["progress", ".nd-panel"]] as const) {
        await expect(page.locator(`.nd-panels [data-panel-host="${kind}"] ${selector}`)).toBeVisible();
      }
      const [side, chat, panel] = await Promise.all(["#side", "main", ".nd-panel"].map(async (selector) => (await page.locator(selector).boundingBox())!));
      // 左から、左ペイン・会話・進捗の順に並び、進捗は右端まで
      expect(side!.x).toBe(0);
      expect(chat!.x).toBeGreaterThanOrEqual(side!.x + side!.width - 1);
      expect(panel!.x).toBeGreaterThan(chat!.x);
      expect(Math.round(panel!.x + panel!.width)).toBe(width);
      // 組ごとにタブの列を出し、組の間に境目を置く。ページはスクロールせず、中身はパネルの中でスクロールする
      await expect(page.locator(".nd-panels .dv-tabs-and-actions-container").filter({ visible: true })).toHaveCount(3);
      await expect(page.locator('.nd-panels .dv-sash[role="separator"]')).toHaveCount(2);
      expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
    });
  }

  for (const colorScheme of ["light", "dark"] as const) {
    test(`パネルの間の線が、${colorScheme === "light" ? "ライト" : "ダーク"}で今のトークンの色になる`, async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await openConversation(page);
      // 組の間の線は、Dockview が 2 つ目からの組の左端に引く
      const colors = await page.evaluate(() =>
        [...document.querySelectorAll(".nd-panels .dv-split-view-container.dv-separator-border > .dv-view-container > .dv-view:not(:first-child)")].map((view) => getComputedStyle(view, "::before").backgroundColor),
      );
      expect(colors).toEqual([BORDER[colorScheme], BORDER[colorScheme]]);
    });
  }

  test("スクリプトと CSS を自分のオリジンに限る CSP のままで配置を描き、CSS の違反を出さない", async ({ page }) => {
    const violations: string[] = [];
    await page.exposeFunction("reportViolation", (directive: string, blocked: string) => {
      if (directive.startsWith("style-src")) violations.push(`${directive} ${blocked}`);
    });
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (event) => void (window as unknown as { reportViolation: (directive: string, blocked: string) => void }).reportViolation(event.violatedDirective, event.blockedURI));
    });
    await page.route(`${DUMMY}/**`, async (route) => {
      if (route.request().resourceType() !== "document") return route.fallback();
      const response = await route.fetch();
      return route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": STRICT_CSP } });
    });
    await openConversation(page);
    expect(await groupKinds(page)).toEqual(["session", "chat", "progress"]);
    expect(violations).toEqual([]);
  });
});

test("1024 px 未満では、パネルの配置を描かず今の並びのまま", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 1024, "スマートフォンとタブレットの幅だけで見る");
  await page.goto(`${DUMMY}/`);
  const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
  await page.goto(`${DUMMY}${href}`);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
  await expect(page.locator(".dv-dockview, .nd-panels")).toHaveCount(0);
  // 補助パネルは今のとおり会話の中に描く
  await page.goto(`${page.url()}?panel=queue`);
  await expect(page.locator("main .nd-panel")).toBeVisible();
});

// パネルを動かす・配置を覚える（docs/nd-factory/panel-layout.md の「動かし方」「配置を覚える所」、#1643）
test.describe("パネルを動かす", () => {
  test.skip(({ viewport }) => viewport!.width !== 1280, "PC の幅だけで見る");

  // 見えている組ごとの、タブの種類の並び。左から、上から順
  const groups = (page: Page) =>
    page.locator(".nd-panels .dv-groupview").evaluateAll((views) =>
      views
        .filter((view) => view.getBoundingClientRect().width > 0)
        .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x || a.getBoundingClientRect().y - b.getBoundingClientRect().y)
        .map((view) => [...view.querySelectorAll("[data-layout-tab]")].map((tab) => tab.getAttribute("data-layout-tab"))),
    );
  const tab = (page: Page, kind: string) => page.locator(`.nd-panels .dv-tab:has([data-layout-tab="${kind}"])`);
  const group = (page: Page, kind: string) => page.locator(`.nd-panels .dv-groupview:has([data-layout-tab="${kind}"])`);
  const widthOf = async (page: Page, kind: string) => Math.round((await group(page, kind).boundingBox())!.width);
  const menuOf = (page: Page, kind: string) => group(page, kind).locator(".nd-layout-menu > .nd-menu-button");

  test("タブを別の組のタブの列へ落とすと組が減り、組の右端へ落とすと組が増える。読み直しても配置が残る", async ({ page }) => {
    await openConversation(page);
    expect(await groups(page)).toEqual([["session"], ["chat"], ["progress"]]);
    await tab(page, "session").dragTo(group(page, "chat").locator(".dv-void-container"));
    await expect.poll(() => groups(page)).toEqual([["chat", "session"], ["progress"]]);
    const content = group(page, "chat").locator(".dv-content-container");
    const box = (await content.boundingBox())!;
    await tab(page, "session").dragTo(content, { targetPosition: { x: box.width - 8, y: box.height / 2 } });
    await expect.poll(() => groups(page)).toEqual([["chat"], ["session"], ["progress"]]);
    // 読み直しても、動かした配置のまま開く
    await page.reload();
    await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
    await expect.poll(() => groups(page)).toEqual([["chat"], ["session"], ["progress"]]);
  });

  test("境目をドラッグと矢印キー・Home で動かす", async ({ page }) => {
    await openConversation(page);
    const sash = page.locator('.nd-panels .dv-sash[role="separator"]').first();
    const before = await widthOf(page, "session");
    const box = (await sash.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => widthOf(page, "session")).toBe(before + 60);
    await sash.focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => widthOf(page, "session")).toBe(before + 76);
    await expect(sash).toHaveAttribute("aria-valuenow", String(before + 76));
    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => widthOf(page, "session")).toBe(before + 60);
    // Home で、左の組をいちばん狭く（左ペインの下限）する
    await page.keyboard.press("Home");
    await expect.poll(() => widthOf(page, "session")).toBe(200);
  });

  test("最大化して戻す・閉じる・初めの配置に戻す", async ({ page }) => {
    await openConversation(page);
    await menuOf(page, "chat").click();
    await page.locator('.nd-layout-menu [data-control="maximize"]').click();
    await expect.poll(() => groups(page)).toEqual([["chat"]]);
    await menuOf(page, "chat").click();
    await page.locator('.nd-layout-menu [data-control="restore"]').click();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["progress"]]);
    // 進捗のタブの「×」で閉じると、URL からも外れる。確認は出さない
    await tab(page, "progress").locator(".dv-default-tab-action").click();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"]]);
    expect(new URL(page.url()).searchParams.has("panel")).toBe(false);
    // 左ペインを「⋯」で閉じると、開くボタンだけの細い列になる
    await menuOf(page, "session").click();
    await page.locator('.nd-layout-menu [data-control="close"]').click();
    await expect.poll(() => groups(page)).toEqual([["chat"]]);
    await expect(page.locator('.nd-frame[data-side="closed"] .nd-side [data-part="side-toggle"]')).toBeVisible();
    // 検索・コマンドの「初めの配置に戻す」は、動かした配置を戻す。閉じた左ペインの開閉はそのまま
    await page.locator('.nd-side [data-part="side-toggle"]').click();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"]]);
    await tab(page, "session").dragTo(group(page, "chat").locator(".dv-void-container"));
    await expect.poll(() => groups(page)).toEqual([["chat", "session"]]);
    await page.locator('[data-nav="search"]').click();
    await page.getByRole("combobox").fill("初めの配置");
    await page.keyboard.press("Enter");
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"]]);
  });

  test("版の違う配置を覚えていたら、読み直すと初めの配置で開く", async ({ page }) => {
    await openConversation(page);
    await tab(page, "session").dragTo(group(page, "chat").locator(".dv-void-container"));
    await expect.poll(() => groups(page)).toEqual([["chat", "session"], ["progress"]]);
    await page.evaluate(() => {
      const kept = JSON.parse(localStorage.getItem("nd-panel-layout")!) as { version: number };
      localStorage.setItem("nd-panel-layout", JSON.stringify({ ...kept, version: kept.version + 1 }));
    });
    await page.reload();
    await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["progress"]]);
  });

  test("キーボードだけで、移す・分ける・閉じるができ、読み上げの違反が無い", async ({ page }) => {
    await openConversation(page);
    // 左ペインの組の「⋯」から、会話の組へ移す
    await menuOf(page, "session").focus();
    await page.keyboard.press("Enter");
    // 会話の組の名前は、チャットのタブの題（セッションの名前）。もう 1 つの行き先は進捗の組
    const moveTo = group(page, "session").locator('[data-control="move-to"]', { hasNotText: "進捗" });
    await expect(moveTo).toBeVisible();
    await moveTo.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => groups(page)).toEqual([["chat", "session"], ["progress"]]);
    // 同じ組の「⋯」から、右に分ける
    await menuOf(page, "chat").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowDown");
    await expect(group(page, "chat").locator('[data-control="split-right"]')).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => groups(page)).toEqual([["chat"], ["session"], ["progress"]]);
    // タブにフォーカスして Delete で閉じる
    await tab(page, "progress").focus();
    await page.keyboard.press("Delete");
    await expect.poll(() => groups(page)).toEqual([["chat"], ["session"]]);
    const { violations } = await new AxeBuilder({ page }).include(".nd-panels-root").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  });
});
