import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { menuOutside } from "./support/measure.ts";
import { paneled } from "./support/panel.ts";

// パネルの配置の初めの配置（docs/nd-factory/panel-layout.md、#1642）。1024 px 以上では、サイドバー・会話・進捗を
// Dockview の 3 つのパネルに描き、パネルの間の線を今のトークンの色にする。640〜1023 px は 2 列の形、640 px 未満は 1 つずつの形で描く

const DUMMY = "http://localhost:4174";
// スクリプトと CSS を自分のオリジンだけに限る CSP。パネルの配置が、これを緩めずに動くかを見る
const STRICT_CSP = "script-src 'self'; style-src 'self'";
// 線の色のトークン（ui/tokens.json・ui/tokens.dark.json の color.border）
const BORDER = { light: "rgb(226, 223, 212)", dark: "rgb(63, 62, 58)" } as const;

// Dockview のパネルの組のうち、中に置いた描き先の種類（screens/frame/panel-hosts.tsx の data-panel-host）
const groupKinds = (page: Page) => page.locator(".nd-panels .dv-groupview [data-panel-host]").evaluateAll((hosts) => hosts.map((host) => host.getAttribute("data-panel-host")));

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
const menuOf = (page: Page, kind: string) => group(page, kind).locator(".nd-layout-menu > .nd-menu-button");

async function openConversationAt(page: Page, search: string): Promise<void> {
  await page.goto(`${DUMMY}/`);
  const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
  await page.goto(`${DUMMY}${href}${search}`);
}

/** 会話と進捗を開く。2 列の形では、進捗が会話と同じ組のタブになり、会話は隠れる */
async function openConversation(page: Page): Promise<void> {
  await openConversationAt(page, "?panel=queue");
  if (page.viewportSize()!.width >= 1024) await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
  await expect(page.locator(".nd-panel")).toBeVisible();
}

test.describe("パネルの配置で描く幅", () => {
  test.skip(({ viewport }) => viewport!.width !== 1280, "PC の幅だけで見る");

  for (const width of [1024, 1280]) {
    test(`${width} px で、サイドバー・会話・進捗を Dockview の 3 つのパネルに左から並べ、タブの列と境目を出す`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await openConversation(page);
      expect(await groupKinds(page)).toEqual(["side", "session", "chat", "progress"]);
      // 中身は、それぞれのパネルの中にある
      for (const [kind, selector] of [["side", "#side"], ["chat", "main"], ["progress", ".nd-panel"]] as const) {
        await expect(page.locator(`.nd-panels [data-panel-host="${kind}"] ${selector}`)).toBeVisible();
      }
      const [side, chat, panel] = await Promise.all(["#side", "main", ".nd-panel"].map(async (selector) => (await page.locator(selector).boundingBox())!));
      // 左から、サイドバー・会話・進捗の順に並び、進捗は右端まで
      expect(side!.x).toBe(48);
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
    expect(await groupKinds(page)).toEqual(["side", "session", "chat", "progress"]);
    expect(violations).toEqual([]);
  });
});

// タブの形とフォーカスのある組の線（docs/nd-factory/panel-layout.md の「動かし方」、#1829）。線と丸みはスクリーンショットの画素で見る
test.describe("タブの形とフォーカスのある組の線", () => {
  test.skip(({ viewport }) => viewport!.width !== 1280, "PC の幅だけで見る");

  // 線の色のトークン（ui/tokens.json・ui/tokens.dark.json の color.focus）
  const FOCUS = { light: [37, 99, 235], dark: [147, 197, 253] } as const;
  type Rgb = readonly [number, number, number];
  type Box = { x: number; y: number; width: number; height: number };
  const same = (a: Rgb, b: Rgb) => a.every((v, i) => Math.abs(v - b[i]!) <= 2);
  // WCAG の相対輝度とコントラスト比
  const luminance = (rgb: Rgb) => {
    const [r, g, b] = rgb.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: Rgb, b: Rgb) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };

  /** ページの見えている範囲のうち box の範囲の画素。座標はビューポートの座標で引く */
  async function pixelsOf(page: Page, box: Box): Promise<(x: number, y: number) => Rgb> {
    const clip = { x: Math.floor(box.x), y: Math.floor(box.y), width: Math.ceil(box.width), height: Math.ceil(box.height) };
    const png = (await page.screenshot({ clip })).toString("base64");
    const data = await page.evaluate(async (encoded) => {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))], { type: "image/png" }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      return [...context.getImageData(0, 0, bitmap.width, bitmap.height).data];
    }, png);
    return (x, y) => {
      const i = ((Math.floor(y) - clip.y) * clip.width + (Math.floor(x) - clip.x)) * 4;
      return [data[i]!, data[i + 1]!, data[i + 2]!];
    };
  }

  const row = (page: Page, kind: string) => group(page, kind).locator(".dv-tabs-and-actions-container");
  // タブの形を描く要素（ui/ui.css の「タブの形」）
  const shape = (page: Page, kind: string) => page.locator(`.nd-panels .dv-tab [data-layout-tab="${kind}"]`);
  const boxOf = async (page: Page, kind: string) => (await shape(page, kind).boundingBox())!;

  /** 組のタブの列で、線の色の画素がある所。タブの上端の 2 px の行の、左右の端の丸みを除いた所に限って線があるかも返す */
  async function lineIn(page: Page, kind: string, focus: Rgb) {
    const strip = (await row(page, kind).boundingBox())!;
    const tab = await boxOf(page, kind);
    const at = await pixelsOf(page, strip);
    const outside: string[] = [];
    for (let y = Math.ceil(strip.y); y < Math.floor(strip.y + strip.height); y++) {
      for (let x = Math.ceil(strip.x); x < Math.floor(strip.x + strip.width); x++) {
        // 線はタブの丸みに沿うので、左右の角（8 px）の中では上端から角の高さまで下りる
        const inTab = y >= tab.y && x >= tab.x && x < tab.x + tab.width;
        const inCorner = y - tab.y < 8 && (x - tab.x < 8 || tab.x + tab.width - x < 8);
        const onLine = inTab && (y - tab.y < 2 || inCorner);
        if (!onLine && same(at(x, y), focus)) outside.push(`${x},${y}`);
      }
    }
    // 角の丸みの分（角の大きさ 8 px で、上端の行は 8 px・次の行は 5 px）を除いて、タブの左端から右端まで途切れない
    const broken = [
      [0, 8],
      [1, 5],
    ].flatMap(([dy, inset]) => Array.from({ length: Math.floor(tab.width) - 2 * inset! }, (_, i) => [tab.x + inset! + i, tab.y + dy!] as const).filter(([x, y]) => !same(at(x, y), focus)));
    return { outside, broken: broken.length, at, tab };
  }

  async function openFocused(page: Page, colorScheme: "light" | "dark") {
    await page.emulateMedia({ colorScheme });
    await openConversation(page);
    // ポインターで会話のペインを押してフォーカスを移す（キーボードのフォーカスの枠を出さない）
    await page.locator("main .nd-chat-flow > li").first().click();
    await expect(group(page, "chat")).toHaveClass(/dv-active-group/);
  }

  for (const colorScheme of ["light", "dark"] as const) {
    const label = colorScheme === "light" ? "ライト" : "ダーク";

    test(`${label}で、線はフォーカスのある組の選ばれているタブの上端に左端から右端まで出て、フォーカスを移すと線も移る`, async ({ page }) => {
      await openFocused(page, colorScheme);
      const chat = await lineIn(page, "chat", FOCUS[colorScheme]);
      expect(chat.broken).toBe(0);
      expect(chat.outside).toEqual([]);
      // フォーカスの無い組の選ばれているタブには引かない
      for (const kind of ["session", "progress"]) {
        const other = await lineIn(page, kind, FOCUS[colorScheme]);
        expect(other.broken).toBeGreaterThan(0);
        expect(other.outside).toEqual([]);
      }
      // 線と、線の上（タブの列の上の間）・線の下（タブの中）の色のコントラストが 3:1 以上
      const line = chat.at(chat.tab.x + chat.tab.width / 2, chat.tab.y);
      for (const around of [chat.at(chat.tab.x + chat.tab.width / 2, chat.tab.y - 2), chat.at(chat.tab.x + 4, chat.tab.y + 3)]) {
        expect(contrast(line, around)).toBeGreaterThanOrEqual(3);
      }
      // サイドバーの組のタブを押してフォーカスを移すと、線もその組の選ばれているタブへ移る
      await shape(page, "session").click();
      await expect(group(page, "session")).toHaveClass(/dv-active-group/);
      expect((await lineIn(page, "session", FOCUS[colorScheme])).broken).toBe(0);
      for (const kind of ["chat", "progress"]) {
        const other = await lineIn(page, kind, FOCUS[colorScheme]);
        expect(other.broken).toBeGreaterThan(0);
        expect(other.outside).toEqual([]);
      }
    });

    test(`${label}で、タブは上の角が丸く列の上端より下にあり、選ばれているタブの色はすぐ下の中身の背景と同じ`, async ({ page }) => {
      await openFocused(page, colorScheme);
      for (const kind of ["session", "chat", "progress"]) {
        const strip = (await row(page, kind).boundingBox())!;
        const tab = await boxOf(page, kind);
        // タブの上端は、タブの列の上端より下にある
        expect(tab.y).toBeGreaterThanOrEqual(strip.y + 2);
        const at = await pixelsOf(page, { x: strip.x, y: strip.y, width: strip.width, height: strip.height + 8 });
        // 上の左右の角は丸く、角の画素は列の色のまま（左端の 1 px は組の境目の線なので避ける）。下の角は丸めない
        const gap = at(tab.x + tab.width / 2, strip.y);
        expect(same(at(tab.x + 1, tab.y), gap)).toBe(true);
        expect(same(at(tab.x + tab.width - 2, tab.y), gap)).toBe(true);
        const radius = await shape(page, kind).evaluate((el) => [getComputedStyle(el).borderTopLeftRadius, getComputedStyle(el).borderTopRightRadius, getComputedStyle(el).borderBottomLeftRadius]);
        expect(radius.slice(0, 2).every((r) => Number.parseFloat(r) >= 6)).toBe(true);
        expect(radius[2]).toBe("0px");
        // タブの下端のすぐ上（タブの中）と、すぐ下（中身）の画素が同じ色
        const x = tab.x + 4;
        expect(at(x, tab.y + tab.height - 1)).toEqual(at(x, tab.y + tab.height + 1));
        expect(same(at(x, tab.y + tab.height - 1), gap)).toBe(false);
      }
    });

    test(`${label}で、1 つの組にタブが 2 つあるとき、選ばれているタブとほかのタブの背景と枠が違う`, async ({ page }) => {
      await openFocused(page, colorScheme);
      await page.locator('.nd-panels .dv-tab:has([data-layout-tab="progress"])').dragTo(group(page, "chat").locator(".dv-void-container"));
      await expect(group(page, "chat").locator(".dv-tab")).toHaveCount(2);
      // ポインターを重ねたタブは色が変わるので、離してから見る
      await page.mouse.move(0, 0);
      const looks = await group(page, "chat")
        .locator(".dv-tab .dv-default-tab")
        .evaluateAll((tabs) => tabs.map((tab) => ({ selected: tab.closest(".dv-tab")!.classList.contains("dv-active-tab"), background: getComputedStyle(tab).backgroundColor, frame: getComputedStyle(tab).boxShadow })));
      const selected = looks.filter((look) => look.selected);
      const others = looks.filter((look) => !look.selected);
      expect([selected.length, others.length]).toEqual([1, 1]);
      expect(selected[0]!.background).not.toBe(others[0]!.background);
      expect(selected[0]!.frame).not.toBe(others[0]!.frame);
      // 画素でも、ほかのタブは列の色のまま、選ばれているタブは列と違う色に見える
      const strip = (await row(page, "chat").boundingBox())!;
      const at = await pixelsOf(page, strip);
      const gap = at(strip.x + strip.width - 60, strip.y + strip.height / 2);
      for (const kind of ["chat", "progress"]) {
        const tab = await boxOf(page, kind);
        const isSelected = await page.locator(`.nd-panels .dv-tab:has([data-layout-tab="${kind}"])`).evaluate((el) => el.classList.contains("dv-active-tab"));
        expect(same(at(tab.x + 4, tab.y + tab.height - 2), gap)).toBe(!isSelected);
      }
    });
  }
});

test("640 px 未満では、パネルの配置を描かず 1 つずつ出す", async ({ page }) => {
  test.skip(paneled(page.viewportSize()!), "スマートフォンの幅だけで見る");
  await page.goto(`${DUMMY}/`);
  const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
  await page.goto(`${DUMMY}${href}`);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
  await expect(page.locator(".dv-dockview, .nd-panels")).toHaveCount(0);
  // 進捗は会話の中に描く
  await page.goto(`${page.url()}?panel=queue`);
  await expect(page.locator("main .nd-panel")).toBeVisible();
});

// 2 列の形（docs/nd-factory/panel-layout.md の「幅ごとの形」、#2177）
test.describe("2 列の形", () => {
  test.skip(({ viewport }) => viewport!.width !== 768, "タブレットの幅だけで見る");

  const flow = (page: Page) => page.locator('.nd-panels [data-panel-host="chat"] .nd-chat-flow');

  test("800 px では組はサイドバーと右の組の 2 つだけで、動かす項目を出さず、開いたパネルは右の組のタブになる", async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 800 });
    await openConversation(page);
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat", "progress"]]);
    await expect(tab(page, "progress")).toHaveClass(/dv-active-tab/);
    const [side, panel] = [(await group(page, "session").boundingBox())!, (await page.locator(".nd-panel").boundingBox())!];
    expect(panel.x).toBeGreaterThanOrEqual(side.x + side.width - 1);
    expect(Math.round(panel.x + panel.width)).toBe(800);

    // 会話のタブへ戻り、承認待ちの行と設定を開いても、右の組のタブが増えるだけ
    await tab(page, "chat").click();
    await expect(flow(page)).toBeVisible();
    await page.getByRole("toolbar", { name: "アクティビティバー" }).getByRole("button", { name: "承認待ち・問い合わせ", exact: true }).click();
    await page.locator('.nd-side-approvals [data-section="waiting"] [data-row] a').first().click();
    await expect.poll(() => groups(page)).toEqual([["approvals"], ["chat", "progress", "waiting"]]);
    await expect(tab(page, "waiting")).toHaveClass(/dv-active-tab/);
    await page.locator('[data-activity-item="account"]').click();
    await page.locator('.nd-account a[href="/me"]').click();
    await expect.poll(() => groups(page)).toEqual([["approvals"], ["chat", "progress", "waiting", "settings"]]);

    // どちらの組の「⋯」にも、別のペインへ移す項目が無い
    for (const kind of ["approvals", "settings"]) {
      await menuOf(page, kind).click();
      const menu = group(page, kind).locator(".nd-menu-panel");
      await expect(menu.locator('[data-control="close"]')).toBeVisible();
      await expect(menu.locator('[data-control^="move-to"]')).toHaveCount(0);
      await page.keyboard.press("Escape");
    }
    // 組の端へ落としても、組は増えない
    const content = group(page, "chat").locator(".dv-content-container");
    const box = (await content.boundingBox())!;
    await tab(page, "chat").dragTo(content, { targetPosition: { x: box.width - 8, y: box.height / 2 } });
    expect(await groups(page)).toHaveLength(2);
    const { violations } = await new AxeBuilder({ page }).include(".nd-panels-root").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  });

  test("進捗の URL を直に開いて会話が隠れていても進捗を読み、会話のタブを選ぶと最新の発言から見える", async ({ page }) => {
    await openConversationAt(page, "?panel=queue");
    await expect(page.locator('.nd-panels [data-panel-host="progress"] .nd-panel').getByRole("heading", { name: "承認待ち" })).toBeVisible();
    await tab(page, "chat").click();
    await expect(flow(page).locator(":scope > li").last()).toBeInViewport();
  });

  test("幅が 640 px と 1024 px を跨いでも、開いているパネルと、会話にあるフォーカスを保つ", async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 800 });
    await openConversation(page);
    await tab(page, "chat").click();
    await expect(flow(page)).toBeVisible();
    await expect(page).not.toHaveURL(/panel=/);
    const { href } = new URL(page.url());
    await page.locator(".nd-composer textarea").focus();
    for (const width of [1280, 800, 600, 800, 600, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const at = `${width} px`;
      await expect(page.locator(".nd-panels"), at).toHaveCount(paneled({ width }) ? 1 : 0);
      await expect(page, at).toHaveURL(href);
      await expect(page.locator("main .nd-chat-flow > li").first(), at).toBeVisible();
      if (paneled({ width })) await expect.poll(() => groups(page), at).toEqual(width < 1024 ? [["session"], ["chat", "progress"]] : [["session"], ["chat"], ["progress"]]);
      // 会話は作り直すので、同じ会話の本文へ移す
      await expect(page.locator("main:has(.nd-chat-flow)"), at).toBeFocused();
    }
  });

  test("幅が 640 px と 1024 px を跨いでも、進捗を開いたまま、フォーカスを進捗に保つ", async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 800 });
    await openConversation(page);
    await page.locator(".nd-panel").focus();
    for (const width of [1280, 800, 600, 800, 600, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const at = `${width} px`;
      await expect(page.locator(".nd-panels"), at).toHaveCount(paneled({ width }) ? 1 : 0);
      await expect(page.locator(".nd-panel"), at).toBeVisible();
      if (paneled({ width })) await expect.poll(() => groups(page), at).toEqual(width < 1024 ? [["session"], ["chat", "progress"]] : [["session"], ["chat"], ["progress"]]);
      await expect(page.locator(".nd-panel"), at).toBeFocused();
      expect(new URL(page.url()).searchParams.get("panel"), at).toBe("queue");
    }
  });
});

// パネルを動かす・配置を覚える（docs/nd-factory/panel-layout.md の「動かし方」「配置を覚える所」、#1643）
test.describe("パネルを動かす", () => {
  test.skip(({ viewport }) => viewport!.width !== 1280, "PC の幅だけで見る");

  const widthOf = async (page: Page, kind: string) => Math.round((await group(page, kind).boundingBox())!.width);

  const boxOf = async (page: Page, kind: string) => (await group(page, kind).boundingBox())!;
  const moveTo = async (page: Page, kind: string, pane: "main" | "sub" | "terminal") => {
    await menuOf(page, kind).click();
    await group(page, kind).locator(`[data-control="move-to-${pane}"]`).click();
  };
  /** kind のタブを、target の中身の、左上からの割合 x・y の所へ運ぶ。まだ離さない */
  const carry = async (page: Page, kind: string, target: string, x: number, y: number) => {
    const from = (await tab(page, kind).boundingBox())!;
    const to = (await group(page, target).locator(".dv-content-container").boundingBox())!;
    await page.mouse.move(from.x + 12, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 5 });
    await page.mouse.move(to.x + to.width * x, to.y + to.height * y, { steps: 5 });
  };
  /** 落とす先を示す枠に書いた、落ちるペインの名前 */
  const dropName = (page: Page) => page.locator(".nd-panels .dv-content-container .dv-drop-target-selection").evaluate((zone) => getComputedStyle(zone, "::after").content);
  const violationsOf = async (page: Page) => {
    const { violations } = await new AxeBuilder({ page }).include(".nd-panels-root").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    return violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
  };

  test("「⋯」で 3 つのペインの間を動かせる。ターミナルペインはメインペインの下だけに、サブペインは上から下まで出て、最後のパネルを動かすとペインが消える", async ({ page }) => {
    await openConversation(page);
    expect(await groups(page)).toEqual([["session"], ["chat"], ["progress"]]);
    await menuOf(page, "progress").click();
    // 今あるペインは行き先に出さず、出ていないペインは出す
    await expect(group(page, "progress").locator('[data-control^="move-to-"]')).toHaveText(["メインペインへ移す", "ターミナルペインへ移す"]);
    await page.keyboard.press("Escape");
    await moveTo(page, "progress", "terminal");
    // サブペインは空いて消え、進捗は会話の下に出る
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["progress"]]);
    const [above, below] = [await boxOf(page, "chat"), await boxOf(page, "progress")];
    expect([below.x, below.width]).toEqual([above.x, above.width]);
    expect(below.y).toBeGreaterThanOrEqual(above.y + above.height - 1);
    expect(Math.round(above.x + above.width)).toBe(1280);

    // 設定をサブペインへ動かすと、右に上から下まで出て、ターミナルペインはメインペインの下のまま
    await page.locator('[data-activity-item="account"]').click();
    await page.locator('.nd-account a[href="/me"]').click();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat", "settings"], ["progress"]]);
    await moveTo(page, "settings", "sub");
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["progress"], ["settings"]]);
    const [side, main, terminal, sub] = [await boxOf(page, "session"), await boxOf(page, "chat"), await boxOf(page, "progress"), await boxOf(page, "settings")];
    expect([sub.y, sub.height]).toEqual([side.y, side.height]);
    expect(Math.round(sub.x + sub.width)).toBe(1280);
    expect(terminal.width).toBe(main.width);
    expect(terminal.x + terminal.width).toBeLessThanOrEqual(sub.x + 1);

    // 読み直しても、動かした配置のまま開く
    await page.reload();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["progress"], ["settings"]]);
    await moveTo(page, "progress", "main");
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat", "progress"], ["settings"]]);
    // 最後のパネルを閉じても、ペインが消えて残りが場所を埋める
    await tab(page, "settings").locator(".dv-default-tab-action").click();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat", "progress"]]);
    expect(Math.round((await boxOf(page, "chat")).x + (await boxOf(page, "chat")).width)).toBe(1280);
  });

  test("ドラッグで 3 つのペインの間を動かせる。出ているペインでは端へ落としても分かれず、出ていないペインの側の端へ落とすと、名前を示してからそのペインが現れる", async ({ page }) => {
    await openConversation(page);
    // 右端のサブペインは出ているので、メインペインの右端へ落としても、メインペインのタブになる
    await carry(page, "progress", "chat", 0.97, 0.5);
    expect(await dropName(page)).toBe('"メインペイン"');
    await page.mouse.up();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat", "progress"]]);
    // 何も出ない側（左と上）の端へ落としても分かれない
    for (const [x, y] of [[0.02, 0.5], [0.5, 0.02]] as const) {
      await carry(page, "progress", "chat", x, y);
      await page.mouse.up();
      expect(await groups(page)).toEqual([["session"], ["chat", "progress"]]);
    }
    // 下端へ落とすとターミナルペイン、右端へ落とすとサブペインが現れる
    await carry(page, "progress", "chat", 0.5, 0.9);
    expect(await dropName(page)).toBe('"ターミナルペイン"');
    await page.mouse.up();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["progress"]]);
    expect((await boxOf(page, "progress")).x).toBe((await boxOf(page, "chat")).x);
    await carry(page, "progress", "chat", 0.9, 0.5);
    expect(await dropName(page)).toBe('"サブペイン"');
    await page.mouse.up();
    await expect.poll(async () => (await boxOf(page, "progress")).x).toBeGreaterThan((await boxOf(page, "chat")).x);
    expect((await boxOf(page, "progress")).height).toBe((await boxOf(page, "session")).height);
    // 現れるペインは、前と同じ大きさ
    expect((await boxOf(page, "progress")).width).toBe(360);
    // タブの列へ落としても、そのペインのタブになる
    await tab(page, "progress").dragTo(group(page, "chat").locator(".dv-void-container"));
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat", "progress"]]);
  });

  test("境目で変えたサブペインの幅は、閉じて開き直しても、読み直した後に開いても同じ", async ({ page }) => {
    await openConversation(page);
    const sash = page.locator('.nd-panels .dv-sash[role="separator"]').last();
    await sash.focus();
    for (let i = 0; i < 3; i += 1) await page.keyboard.press("ArrowLeft");
    await expect.poll(async () => (await boxOf(page, "progress")).width).toBe(408);
    const side = (await boxOf(page, "session")).width;
    const toggle = page.getByRole("button", { name: "進捗", exact: true });
    for (const reload of [false, true]) {
      await tab(page, "progress").locator(".dv-default-tab-action").click();
      await expect.poll(() => groups(page)).toEqual([["session"], ["chat"]]);
      if (reload) await page.reload();
      await toggle.click();
      await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["progress"]]);
      expect([(await boxOf(page, "session")).width, (await boxOf(page, "progress")).width]).toEqual([side, 408]);
    }
  });

  test("1024 px では、サイドバー・メインペイン・サブペインが下限の幅で並び、はみ出さない", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await openConversation(page);
    // サイドバーをいちばん広くしても、メインペインは 464 px、サブペインは 280 px を保つ
    await page.locator('.nd-panels .dv-sash[role="separator"]').first().focus();
    await page.keyboard.press("End");
    await expect.poll(async () => [(await boxOf(page, "chat")).width, (await boxOf(page, "progress")).width]).toEqual([464, 280]);
    await page.locator('[data-activity-item="account"]').click();
    await page.locator('.nd-account a[href="/me"]').click();
    await moveTo(page, "settings", "terminal");
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["settings"], ["progress"]]);
    const boxes = [await boxOf(page, "session"), await boxOf(page, "chat"), await boxOf(page, "progress")];
    expect(boxes[0]!.width).toBeGreaterThanOrEqual(200);
    expect(boxes.slice(1).map(({ width }) => width)).toEqual([464, 280]);
    expect((await boxOf(page, "settings")).height).toBeGreaterThanOrEqual(120);
    expect(Math.round(boxes[2]!.x + boxes[2]!.width)).toBe(1024);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test("問い合わせの材料は、サブペインに開く", async ({ page }) => {
    await openConversationAt(page, "");
    await page.getByRole("toolbar", { name: "アクティビティバー" }).getByRole("button", { name: "承認待ち・問い合わせ", exact: true }).click();
    await page.locator('.nd-side-approvals [data-section="waiting"] [data-row] a').first().click();
    await expect.poll(() => groups(page)).toEqual([["approvals"], ["chat"], ["waiting"]]);
    const [side, sub] = [await boxOf(page, "approvals"), await boxOf(page, "waiting")];
    expect([sub.y, sub.height]).toEqual([side.y, side.height]);
    expect(Math.round(sub.x + sub.width)).toBe(1280);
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
    // Home で、左の組をいちばん狭く（サイドバーの下限）する
    await page.keyboard.press("Home");
    await expect.poll(() => widthOf(page, "session")).toBe(200);
  });

  test("低い窓でターミナルペインの「⋯」を開くと、メニューは下端の状態の行の手前に出て、下に入らない高さでは上へ開く（#2221・#2274）", async ({ page }) => {
    await openConversation(page);
    const content = group(page, "chat").locator(".dv-content-container");
    const box = (await content.boundingBox())!;
    await tab(page, "progress").dragTo(content, { targetPosition: { x: box.width / 2, y: box.height - 8 } });
    await expect.poll(async () => (await group(page, "progress").boundingBox())!.y).toBeGreaterThan(box.y + 100);
    await page.setViewportSize({ width: 1280, height: 400 });
    await expect.poll(async () => (await page.locator(".nd-bar").boundingBox())!.y).toBeLessThan(400);
    const panel = group(page, "progress").locator(".nd-layout-menu > .nd-menu-panel");
    await menuOf(page, "progress").click();
    const [button, above] = [(await menuOf(page, "progress").boundingBox())!, (await panel.boundingBox())!];
    expect(above.y + above.height).toBeLessThanOrEqual(button.y + 1);
    expect(await menuOutside(panel)).toEqual([]);
    await page.keyboard.press("Escape");

    // 広げた分はメインペインに付かずターミナルペインが伸びるので、面が窓の下端までに入り、状態の行に重なる高さになる
    await page.setViewportSize({ width: 1280, height: 480 });
    await expect.poll(async () => (await page.locator(".nd-bar").boundingBox())!.y).toBeGreaterThan(400);
    await menuOf(page, "progress").click();
    const menu = (await panel.boundingBox())!;
    const bar = (await page.locator(".nd-bar").boundingBox())!;
    expect(menu.y + menu.height).toBeGreaterThan(bar.y + 8);
    const front = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest(".nd-layout-menu, .nd-bar")?.className, [menu.x + 16, bar.y + 4]);
    expect(front).toContain("nd-layout-menu");
    expect(await menuOutside(panel)).toEqual([]);
  });

  test("最大化して戻す・閉じる・初めの配置に戻す", async ({ page }) => {
    await openConversation(page);
    await menuOf(page, "chat").click();
    await page.locator('.nd-layout-menu [data-control="maximize"]').click();
    await expect.poll(() => groups(page)).toEqual([["chat"]]);
    await menuOf(page, "chat").click();
    await page.locator('.nd-layout-menu [data-control="restore"]').click();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["progress"]]);
    // 検索・コマンドの「初めの配置に戻す」は、動かした配置を戻す
    await tab(page, "progress").dragTo(group(page, "chat").locator(".dv-void-container"));
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat", "progress"]]);
    await page.locator('[data-nav="search"]').click();
    await page.getByRole("dialog").getByRole("combobox").fill("初めの配置");
    await page.keyboard.press("Enter");
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["progress"]]);
    // 進捗のタブの「×」で閉じると、URL からも外れる。確認は出さない
    await tab(page, "progress").locator(".dv-default-tab-action").click();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"]]);
    expect(new URL(page.url()).searchParams.has("panel")).toBe(false);
    // サイドバーを「⋯」で閉じると、アクティビティバーだけが残る
    await menuOf(page, "session").click();
    await page.locator('.nd-layout-menu [data-control="close"]').click();
    await expect.poll(() => groups(page)).toEqual([["chat"]]);
    await expect(page.locator('[data-activity-item="session"]')).toBeFocused();
    await page.locator('[data-activity-item="session"]').click();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"]]);
  });

  test("右に分けた前の配置は、メインペインとサブペインに入る。壊れた値と、版の違う値では、初めの配置で開く", async ({ page }) => {
    await openConversation(page);
    // 前の版（4）。会話の右に設定と進捗を分け、会話の下に組を置いた形
    await page.evaluate(() => {
      type Leaf = { type: string; size: number; data: { id: string; views: string[]; activeView: string } };
      type Kept = { version: number; sizes?: object; desktop: { activeGroup: string; grid: { root: { data: Leaf[] } }; panels: Record<string, object> } };
      const kept = JSON.parse(localStorage.getItem("nd-panel-layout")!) as Kept;
      const [side, chat, progress] = kept.desktop.grid.root.data as [Leaf, Leaf, Leaf];
      const renamed = (leaf: Leaf, id: string, size: number) => ({ ...leaf, size, data: { ...leaf.data, id } });
      const page = { type: "leaf", size: 300, data: { id: "4", views: ["page"], activeView: "page" } };
      kept.version = 4;
      delete kept.sizes;
      kept.desktop.activeGroup = "2";
      kept.desktop.panels["page"] = { id: "page", contentComponent: "page", minimumWidth: 464 };
      const height = chat.size;
      kept.desktop.grid.root.data = [renamed(side, "1", side.size), { type: "branch", size: chat.size - 40, data: [renamed(chat, "2", height), page] } as unknown as Leaf, renamed(progress, "3", progress.size + 40)];
      localStorage.setItem("nd-panel-layout", JSON.stringify(kept));
    });
    await page.reload();
    await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["progress"]]);
    expect((await boxOf(page, "progress")).width).toBe(400);
    expect((await boxOf(page, "progress")).x).toBeGreaterThan((await boxOf(page, "chat")).x);

    for (const broken of ["{", '{"version":3,"desktop":{}}', '{"version":4,"desktop":{"grid":{"root":{"type":"branch","data":[1]}},"panels":{}}}', '{"version":5,"desktop":{"grid":{"root":{"type":"branch","data":[{"type":"leaf","data":{"id":"7","views":["page"]}}]}},"panels":{"page":{"id":"page","contentComponent":"page"}}}}']) {
      await page.evaluate((value) => localStorage.setItem("nd-panel-layout", value), broken);
      await page.reload();
      await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
      await expect.poll(() => groups(page), broken).toEqual([["session"], ["chat"], ["progress"]]);
      expect((await boxOf(page, "progress")).width, broken).toBe(360);
    }
  });

  test("キーボードだけで、3 つのペインの間を移す・閉じるができ、フォーカスを失わず、読み上げの違反が無い", async ({ page }) => {
    await openConversation(page);
    const move = async (pane: string) => {
      await menuOf(page, "progress").focus();
      await page.keyboard.press("Enter");
      const item = group(page, "progress").locator(`[data-control="move-to-${pane}"]`);
      await expect(item).toBeVisible();
      for (let i = 0; i < 4 && !(await item.evaluate((element) => element === document.activeElement)); i += 1) await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      // 「⋯」のあったペインが消えても、動かしたタブにフォーカスが残る
      await expect(tab(page, "progress")).toBeFocused();
    };
    await move("terminal");
    await expect.poll(async () => (await boxOf(page, "progress")).y).toBeGreaterThan((await boxOf(page, "chat")).y);
    expect(await violationsOf(page)).toEqual([]);
    await move("main");
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat", "progress"]]);
    await move("sub");
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"], ["progress"]]);
    expect(await violationsOf(page)).toEqual([]);
    // 動かしたタブから、続けて Delete で閉じる
    await page.keyboard.press("Delete");
    await expect.poll(() => groups(page)).toEqual([["session"], ["chat"]]);
    expect(await violationsOf(page)).toEqual([]);
  });
});
