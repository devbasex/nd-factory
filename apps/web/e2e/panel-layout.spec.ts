import { expect, type Page, test } from "@playwright/test";

// パネルの配置の初めの配置（docs/nd-factory/panel-layout.md、#1642）。1024 px 以上では、左ペイン・会話・補助パネルを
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
    test(`${width} px で、左ペイン・会話・補助パネルを Dockview の 3 つのパネルに左から並べ、タブの列と境目を出さない`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await openConversation(page);
      expect(await groupKinds(page)).toEqual(["session", "chat", "side"]);
      // 中身は、それぞれのパネルの中にある
      for (const [kind, selector] of [["session", "#side"], ["chat", "main"], ["side", ".nd-panel"]] as const) {
        await expect(page.locator(`.nd-panels [data-panel-host="${kind}"] ${selector}`)).toBeVisible();
      }
      const [side, chat, panel] = await Promise.all(["#side", "main", ".nd-panel"].map(async (selector) => (await page.locator(selector).boundingBox())!));
      // 左から、左ペイン・会話・補助パネルの順に並び、補助パネルは右端まで
      expect(side!.x).toBe(0);
      expect(chat!.x).toBeGreaterThanOrEqual(side!.x + side!.width - 1);
      expect(panel!.x).toBeGreaterThan(chat!.x);
      expect(Math.round(panel!.x + panel!.width)).toBe(width);
      // ドラッグはまだ止める。タブの列・境目・ドラッグできる所は出さない
      await expect(page.locator(".nd-panels :is(.dv-tabs-and-actions-container, .dv-sash)").filter({ visible: true })).toHaveCount(0);
      await expect(page.locator('.nd-panels [draggable="true"]').filter({ visible: true })).toHaveCount(0);
    });
  }

  for (const colorScheme of ["light", "dark"] as const) {
    test(`パネルの間の線が、${colorScheme === "light" ? "ライト" : "ダーク"}で今のトークンの色になる`, async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await openConversation(page);
      const colors = await page.evaluate(() => {
        const of = (selector: string) => getComputedStyle(document.querySelector(selector)!);
        return { side: of(".nd-panels #side").borderInlineEndColor, panel: of(".nd-panels .nd-panel").borderInlineStartColor };
      });
      expect(colors).toEqual({ side: BORDER[colorScheme], panel: BORDER[colorScheme] });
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
    expect(await groupKinds(page)).toEqual(["session", "chat", "side"]);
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
