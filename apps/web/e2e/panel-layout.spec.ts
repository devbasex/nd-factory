import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { menuOutside } from "./support/measure.ts";
import { paneled } from "./support/panel.ts";

// パネルの配置の初めの配置（docs/nd-factory/panel-layout.md、#1642）。1024 px 以上では、サイドバー・会話・進捗を
// Dockview の 3 つのパネルに描き、パネルの間の線を今のトークンの色にする。640〜1023 px は 2 列の形、640 px 未満は 1 つずつの形で描く。
// ドラッグ・幅・重なり・画素の色だけを見る。「⋯」とキーボードで移す・閉じる・最大化・初めの配置に戻す・読み直しは test/panels-app.test.tsx と test/panel-layout.test.tsx が見る

const DUMMY = "http://localhost:4174";
// スクリプトと CSS を自分のオリジンだけに限る CSP。パネルの配置が、これを緩めずに動くかを見る
const STRICT_CSP = "script-src 'self'; style-src 'self'";
// 線の色のトークン（ui/tokens.json・ui/tokens.dark.json の color.border）
const BORDER = { light: "rgb(226, 223, 212)", dark: "rgb(63, 62, 58)" } as const;

// Dockview のペインのうち、中に置いた描き先の種類（screens/frame/panel-hosts.tsx の data-panel-host）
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

// 1024 px の並びと下限は「パネルを動かす」の中のテストが見る
test("自分のオリジンに限る CSP のまま、サイドバー・会話・進捗を左から並べて描き、CSS の違反を出さない。間の線は、明暗のどちらでも今のトークンの色になる", async ({ page }) => {
  test.skip(page.viewportSize()!.width !== 1280, "PC の幅だけで見る");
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
  const [side, chat, panel] = await Promise.all(["#side", "main", ".nd-panel"].map(async (selector) => (await page.locator(selector).boundingBox())!));
  // 左から、サイドバー・会話・進捗の順に並び、進捗は右端まで
  expect(side!.x).toBe(48);
  expect(chat!.x).toBeGreaterThanOrEqual(side!.x + side!.width - 1);
  expect(panel!.x).toBeGreaterThan(chat!.x);
  expect(Math.round(panel!.x + panel!.width)).toBe(1280);
  // サイドバーのほかの組にタブの列を出し、組の間に境目を置く。ページはスクロールせず、中身はパネルの中でスクロールする
  await expect(page.locator(".nd-panels .dv-tabs-and-actions-container").filter({ visible: true })).toHaveCount(2);
  await expect(page.locator('.nd-panels .dv-sash[role="separator"]')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    // 組の間の線は、Dockview が 2 つ目からの組の左端に引く
    const colors = await page.evaluate(() =>
      [...document.querySelectorAll(".nd-panels .dv-split-view-container.dv-separator-border > .dv-view-container > .dv-view:not(:first-child)")].map((view) => getComputedStyle(view, "::before").backgroundColor),
    );
    expect(colors, colorScheme).toEqual([BORDER[colorScheme], BORDER[colorScheme]]);
  }
  expect(violations).toEqual([]);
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
  // タブの形を描く要素（ui/styles/panels.css の「タブの形」）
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

  const SCHEMES = ["light", "dark"] as const;

  async function focusChat(page: Page) {
    // ポインターで会話のペインを押してフォーカスを移す（キーボードのフォーカスの枠を出さない）
    await page.locator("main .nd-chat-flow > li").first().click();
    await expect(group(page, "chat")).toHaveClass(/dv-active-group/);
  }

  test("明暗のどちらでも、線はフォーカスのある組の選ばれているタブの上端だけに出て、フォーカスとともに移る。タブは上の角が丸く、選ばれているタブだけがすぐ下の中身と同じ色になる", async ({ page }) => {
    await openConversation(page);
    for (const colorScheme of SCHEMES) {
      await page.emulateMedia({ colorScheme });
      await focusChat(page);
      const { broken, outside, at, tab } = await lineIn(page, "chat", FOCUS[colorScheme]);
      expect([broken, outside]).toEqual([0, []]);
      // 線と、線の上（タブの列の上の間）・線の下（タブの中）の色のコントラストが 3:1 以上
      const middle = tab.x + tab.width / 2;
      for (const y of [tab.y - 2, tab.y + 3]) expect(contrast(at(middle, tab.y), at(middle, y))).toBeGreaterThanOrEqual(3);
      // 上の左右の角は丸く、角の画素は列の色のまま（左端の 1 px は組の境目の線なので避ける）。下の角は丸めない
      const gap = at(middle, tab.y - 2);
      expect([at(tab.x + 1, tab.y), at(tab.x + tab.width - 2, tab.y)].every((corner) => same(corner, gap))).toBe(true);
      expect(await shape(page, "chat").evaluate((el) => getComputedStyle(el).borderBottomLeftRadius)).toBe("0px");
      // タブの下端のすぐ上（タブの中）と、すぐ下（中身）の画素が同じ色
      const below = await pixelsOf(page, { x: tab.x, y: tab.y + tab.height - 2, width: 8, height: 6 });
      expect(below(tab.x + 4, tab.y + tab.height - 1)).toEqual(below(tab.x + 4, tab.y + tab.height + 1));
      expect(same(below(tab.x + 4, tab.y + tab.height - 1), gap)).toBe(false);
      // フォーカスの無い組の選ばれているタブには引かず、その組のタブを押すと線も移る
      const other = await lineIn(page, "progress", FOCUS[colorScheme]);
      expect(other.broken).toBeGreaterThan(0);
      expect(other.outside).toEqual([]);
      await shape(page, "progress").click();
      await expect(group(page, "progress")).toHaveClass(/dv-active-group/);
      expect((await lineIn(page, "progress", FOCUS[colorScheme])).broken).toBe(0);
      expect((await lineIn(page, "chat", FOCUS[colorScheme])).broken).toBeGreaterThan(0);
    }

    // 1 つの組にタブが 2 つあるとき、選ばれているタブとほかのタブの背景と枠が違う
    await tab(page, "progress").dragTo(group(page, "chat").locator(".dv-void-container"));
    await expect(group(page, "chat").locator(".dv-tab")).toHaveCount(2);
    // ポインターを重ねたタブは色が変わるので、離してから見る
    await page.mouse.move(0, 0);
    for (const colorScheme of SCHEMES) {
      await page.emulateMedia({ colorScheme });
      const looks = await group(page, "chat")
        .locator(".dv-tab .dv-default-tab")
        .evaluateAll((tabs) => tabs.map((each) => ({ selected: each.closest(".dv-tab")!.classList.contains("dv-active-tab"), background: getComputedStyle(each).backgroundColor, frame: getComputedStyle(each).boxShadow })));
      const [selected, other] = [looks.find((each) => each.selected)!, looks.find((each) => !each.selected)!];
      expect(selected.background).not.toBe(other.background);
      expect(selected.frame).not.toBe(other.frame);
    }
  });
});

// 2 列の形（docs/nd-factory/panel-layout.md の「幅ごとの形」、#2177）
test.describe("2 列の形", () => {
  test.skip(({ viewport }) => viewport!.width !== 768, "タブレットの幅だけで見る");

  const flow = (page: Page) => page.locator('.nd-panels [data-panel-host="chat"] .nd-chat-flow');

  test("800 px では組はサイドバーと右の組の 2 つだけで、開いたパネルは右の組のタブになり、端へ落としても増えない", async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 800 });
    await openConversation(page);
    await expect.poll(() => groups(page)).toEqual([["side"], ["chat", "progress"]]);
    await expect(tab(page, "progress")).toHaveClass(/dv-active-tab/);
    const [side, panel] = [(await group(page, "side").boundingBox())!, (await page.locator(".nd-panel").boundingBox())!];
    expect(panel.x).toBeGreaterThanOrEqual(side.x + side.width - 1);
    expect(Math.round(panel.x + panel.width)).toBe(800);

    // 会話が隠れたまま読んでいても、会話のタブを選ぶと最新の発言から見える
    await tab(page, "chat").click();
    await expect(flow(page).locator(":scope > li").last()).toBeInViewport();
    // 承認待ちの行を開いても、右の組のタブが増えるだけ
    await page.getByRole("toolbar", { name: "アクティビティバー" }).getByRole("button", { name: "承認待ち・問い合わせ", exact: true }).click();
    await page.locator('.nd-side-approvals [data-section="waiting"] [data-row] a').first().click();
    await expect.poll(() => groups(page)).toEqual([["side"], ["chat", "progress", "waiting"]]);
    await expect(tab(page, "waiting")).toHaveClass(/dv-active-tab/);
    // 組の端へ落としても、組は増えない
    const content = group(page, "chat").locator(".dv-content-container");
    const box = (await content.boundingBox())!;
    await tab(page, "chat").dragTo(content, { targetPosition: { x: box.width - 8, y: box.height / 2 } });
    expect(await groups(page)).toHaveLength(2);
    const { violations } = await new AxeBuilder({ page }).include(".nd-panels-root").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  });

  test("幅が 640 px と 1024 px を跨いでも、開いているパネルと、会話にあるフォーカスを保つ", async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 800 });
    await openConversation(page);
    await tab(page, "chat").click();
    await expect(flow(page)).toBeVisible();
    await expect(page).not.toHaveURL(/panel=/);
    const { href } = new URL(page.url());
    await page.locator(".nd-composer textarea").focus();
    for (const width of [1280, 800, 600, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const at = `${width} px`;
      await expect(page.locator(".nd-panels"), at).toHaveCount(paneled({ width }) ? 1 : 0);
      await expect(page, at).toHaveURL(href);
      await expect(page.locator("main .nd-chat-flow > li").first(), at).toBeVisible();
      if (paneled({ width })) await expect.poll(() => groups(page), at).toEqual(width < 1024 ? [["side"], ["chat", "progress"]] : [["side"], ["chat"], ["progress"]]);
      // 会話は作り直すので、同じ会話の本文へ移す
      await expect(page.locator("main:has(.nd-chat-flow)"), at).toBeFocused();
    }
  });
});

// パネルを動かす・配置を覚える（docs/nd-factory/panel-layout.md の「動かし方」「配置を覚える所」、#1643）
test.describe("パネルを動かす", () => {
  test.skip(({ viewport }) => viewport!.width !== 1280, "PC の幅だけで見る");

  const widthOf = async (page: Page, kind: string) => Math.round((await group(page, kind).boundingBox())!.width);

  const boxOf = async (page: Page, kind: string) => (await group(page, kind).boundingBox())!;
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

  test("ドラッグで 3 つのペインの間を動かせる。出ているペインでは端へ落としても分かれず、出ていないペインの側の端へ落とすと、名前を示してからそのペインが現れる", async ({ page }) => {
    await openConversation(page);
    // 右端のサブペインは出ているので、メインペインの右端へ落としても、メインペインのタブになる
    await carry(page, "progress", "chat", 0.97, 0.5);
    expect(await dropName(page)).toBe('"メインペイン"');
    await page.mouse.up();
    await expect.poll(() => groups(page)).toEqual([["side"], ["chat", "progress"]]);
    // 何も出ない側（左と上）の端へ落としても分かれない
    for (const [x, y] of [[0.02, 0.5], [0.5, 0.02]] as const) {
      await carry(page, "progress", "chat", x, y);
      await page.mouse.up();
      expect(await groups(page)).toEqual([["side"], ["chat", "progress"]]);
    }
    // 下端へ落とすとターミナルペイン、右端へ落とすとサブペインが現れる。下端では、落とした後と同じ位置と大きさの枠だけを出す
    await carry(page, "progress", "chat", 0.5, 0.9);
    const frame = page.locator(".nd-drop-frame");
    await expect(frame).toHaveText("ターミナルペイン（メインペインの下だけ）");
    await expect(page.locator(".nd-panels .dv-content-container .dv-drop-target-selection")).toBeHidden();
    const framed = await frame.boundingBox();
    await page.mouse.up();
    await expect(frame).toBeHidden();
    await expect.poll(() => groups(page)).toEqual([["side"], ["chat"], ["progress"]]);
    expect(await boxOf(page, "progress")).toEqual(framed);
    expect((await boxOf(page, "progress")).x).toBe((await boxOf(page, "chat")).x);
    await carry(page, "progress", "chat", 0.9, 0.5);
    expect(await dropName(page)).toBe('"サブペイン"');
    await page.mouse.up();
    await expect.poll(async () => (await boxOf(page, "progress")).x).toBeGreaterThan((await boxOf(page, "chat")).x);
    expect((await boxOf(page, "progress")).height).toBe((await boxOf(page, "side")).height);
    // 現れるペインは、前と同じ大きさ
    expect((await boxOf(page, "progress")).width).toBe(360);
    // タブの列へ落としても、そのペインのタブになる
    await tab(page, "progress").dragTo(group(page, "chat").locator(".dv-void-container"));
    await expect.poll(() => groups(page)).toEqual([["side"], ["chat", "progress"]]);
  });

  test("境目をドラッグと矢印キー・Home・End で動かし、変えたサブペインの幅は、閉じて読み直した後に開いても同じ。1024 px では下限の幅で並び、はみ出さない", async ({ page }) => {
    await openConversation(page);
    const [first, last] = [page.locator('.nd-panels .dv-sash[role="separator"]').first(), page.locator('.nd-panels .dv-sash[role="separator"]').last()];
    const before = await widthOf(page, "side");
    const box = (await first.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => widthOf(page, "side")).toBe(before + 60);
    await first.focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => widthOf(page, "side")).toBe(before + 76);
    await expect(first).toHaveAttribute("aria-valuenow", String(before + 76));
    // Home で、左の組をいちばん狭く（サイドバーの下限）する
    await page.keyboard.press("Home");
    await expect.poll(() => widthOf(page, "side")).toBe(200);
    await last.focus();
    for (let i = 0; i < 3; i += 1) await page.keyboard.press("ArrowLeft");
    await expect.poll(() => widthOf(page, "progress")).toBe(408);
    await tab(page, "progress").locator(".dv-default-tab-action").click();
    await expect.poll(() => groups(page)).toEqual([["side"], ["chat"]]);
    await page.reload();
    await page.getByRole("button", { name: "進捗", exact: true }).click();
    await expect.poll(async () => [await widthOf(page, "side"), await widthOf(page, "progress")]).toEqual([200, 408]);

    await page.setViewportSize({ width: 1024, height: 800 });
    // サイドバーをいちばん広くしても、メインペインは 464 px、サブペインは 280 px を保つ
    await first.focus();
    await page.keyboard.press("End");
    await expect.poll(async () => [await widthOf(page, "chat"), await widthOf(page, "progress")]).toEqual([464, 280]);
    await page.locator('[data-activity-item="account"]').click();
    await page.locator('.nd-account a[href="/me"]').click();
    await menuOf(page, "settings").click();
    await group(page, "settings").locator('[data-control="move-to-terminal"]').click();
    // ターミナルペインはメインペインの下だけに、サブペインは上から下まで出る
    await expect.poll(() => groups(page)).toEqual([["side"], ["chat"], ["settings"], ["progress"]]);
    const [side, main, terminal, sub] = [await boxOf(page, "side"), await boxOf(page, "chat"), await boxOf(page, "settings"), await boxOf(page, "progress")];
    expect([terminal.x, terminal.width]).toEqual([main.x, main.width]);
    expect(terminal.y).toBeGreaterThanOrEqual(main.y + main.height - 1);
    expect(terminal.height).toBeGreaterThanOrEqual(120);
    expect([sub.y, sub.height]).toEqual([side.y, side.height]);
    expect([main.width, sub.width]).toEqual([464, 280]);
    expect(Math.round(sub.x + sub.width)).toBe(1024);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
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
    await page.setViewportSize({ width: 1280, height: 520 });
    await expect.poll(async () => (await page.locator(".nd-bar").boundingBox())!.y).toBeGreaterThan(440);
    await menuOf(page, "progress").click();
    const menu = (await panel.boundingBox())!;
    const bar = (await page.locator(".nd-bar").boundingBox())!;
    expect(menu.y + menu.height).toBeGreaterThan(bar.y + 8);
    const front = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest(".nd-layout-menu, .nd-bar")?.className, [menu.x + 16, bar.y + 4]);
    expect(front).toContain("nd-layout-menu");
    expect(await menuOutside(panel)).toEqual([]);
  });
});
