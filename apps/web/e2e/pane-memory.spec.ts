import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { layoutTab } from "./support/panel.ts";

// 出現場所の記憶（docs/nd-factory/panel-layout.md の「出現場所の記憶」「初めの配置」、#2238）。種類ごとに決まったペインへ開き、
// 別のペインへ動かすと次もそこに開く。エディターの出現場所は editor-panel.spec.ts が見る

const DUMMY = "http://localhost:4174";
const DOCS = "/p/prj_01935b4e-7c2a-7d10-8f3e-00000000a011/docs?repo=acme%2Fweb&path=";
const DESIGN = `${DOCS}docs%2Fdesign.md`;
const API = `${DOCS}docs%2Fdetail%2Fapi.md`;

test.skip(({ viewport }) => viewport!.width !== 1280, "PC の幅だけで見る");

// 見えているペインごとの、タブの種類の並び。左から、上から順
const panes = (page: Page) =>
  page.locator(".nd-panels .dv-groupview").evaluateAll((views) =>
    views
      .filter((view) => view.getBoundingClientRect().width > 0)
      .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x || a.getBoundingClientRect().y - b.getBoundingClientRect().y)
      .map((view) => [...view.querySelectorAll("[data-layout-tab]")].map((tab) => tab.getAttribute("data-layout-tab"))),
  );
const paneOf = (page: Page, tab: string) => page.locator(`.nd-panels .dv-groupview:has(${tab})`);
const kindTab = (kind: string) => `[data-layout-tab="${kind}"]`;
const talks = (page: Page) => page.locator(".nd-sessions [data-local-session] a");
const flow = (page: Page) => page.locator('.nd-panels [data-panel-host="chat"] .nd-chat-flow > li').first();
const idOf = (href: string) => href.split("/").at(-1)!;
const chatTab = (href: string) => `[data-layout-panel$="/${idOf(href)}"]`;
const homes = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem("nd-panel-layout") ?? "{}") as { homes?: object }).homes ?? {});

/** 進捗を開いた 1 つ目の会話を開き、別々の会話 3 つのパスを返す */
async function openTalk(page: Page): Promise<[string, string, string]> {
  await page.goto(`${DUMMY}/`);
  await expect(talks(page).nth(2)).toBeVisible();
  const hrefs = await talks(page).evaluateAll((links) => links.slice(0, 3).map((link) => link.getAttribute("href")!));
  await page.goto(`${DUMMY}${hrefs[0]!}?panel=queue`);
  await expect(flow(page)).toBeVisible();
  await expect.poll(() => panes(page)).toEqual([["session"], ["chat"], ["progress"]]);
  return hrefs as [string, string, string];
}

/** tab のタブを選び、「⋯」でペインへ移す */
async function moveTo(page: Page, tab: string, pane: "main" | "sub" | "terminal"): Promise<void> {
  await page.locator(`.nd-panels .dv-tab:has(${tab})`).click();
  await paneOf(page, tab).locator(".nd-layout-menu > .nd-menu-button").click();
  await paneOf(page, tab).locator(`[data-control="move-to-${pane}"]`).click();
}

/** 「⋯」に出る、その種類の今の出現場所 */
async function homeText(page: Page, tab: string): Promise<string | null> {
  const button = paneOf(page, tab).locator(".nd-layout-menu > .nd-menu-button");
  await button.click();
  const text = await paneOf(page, tab).locator('[data-part="panel-home"]').textContent();
  await page.keyboard.press("Escape");
  return text;
}

/** 「×」は選んでいるタブにだけ出るので、選んでから閉じる */
async function closeTab(page: Page, kind: string): Promise<void> {
  await layoutTab(page, kind).click();
  await layoutTab(page, kind).locator(".dv-default-tab-action").click();
}

async function openMaterial(page: Page): Promise<void> {
  await page.locator('.nd-header [data-nav="waiting"]').click();
  await page.locator('.nd-side-approvals [data-section="waiting"] [data-row] a').first().click();
  await expect(page.locator('[data-panel-host="waiting"] [data-material]')).toBeVisible();
}

async function openSettings(page: Page): Promise<void> {
  await page.locator('[data-activity-item="account"]').click();
  await page.locator('.nd-account a[href="/me"]').click();
  await expect(page.locator('[data-panel-host="settings"] .nd-settings')).toBeVisible();
}

const reset = async (page: Page, tab: string) => {
  await paneOf(page, tab).locator(".nd-layout-menu > .nd-menu-button").click();
  await paneOf(page, tab).locator('[data-control="reset"]').click();
};

test("会話・文書・承認待ちの詳細・設定はメインペインに、進捗はサブペインに開く。開いている中身は、どのペインにあってもそのタブへ移る", async ({ page }) => {
  await openTalk(page);
  await page.goto(`${DUMMY}${DESIGN}`);
  await expect(page.locator(".nd-docs-body")).toBeVisible();
  await openMaterial(page);
  await openSettings(page);
  await expect.poll(() => panes(page)).toEqual([["approvals"], ["chat", "document", "waiting", "settings"], ["progress"]]);
  // プレビューのタブは種類ごとに 1 つで、文書は承認待ちの詳細とも会話とも入れ替わらない
  for (const kind of ["chat", "document", "waiting"]) await expect(page.locator(`.nd-panels ${kindTab(kind)}[data-preview="true"]`)).toHaveCount(1);

  // 設定をサブペインへ動かしても、入口からそのタブへ移り、増えない
  await moveTo(page, kindTab("settings"), "sub");
  await layoutTab(page, "progress").click();
  await openSettings(page);
  await expect(layoutTab(page, "settings")).toHaveClass(/dv-active-tab/);
  await expect.poll(() => panes(page)).toEqual([["approvals"], ["chat", "document", "waiting"], ["progress", "settings"]]);
});

test("文書をサブペインへ動かすと、次の文書もサブペインに開く。読み直しても同じで、ほかの種類は変わらず、「⋯」に今の出現場所が出る", async ({ page }) => {
  await openTalk(page);
  await page.goto(`${DUMMY}${DESIGN}`);
  await expect(page.locator(".nd-docs-body")).toBeVisible();
  expect(await homeText(page, kindTab("document"))).toBe("文書はメインペインに開きます");
  await moveTo(page, kindTab("document"), "sub");
  await expect.poll(() => panes(page)).toEqual([["session"], ["chat"], ["progress", "document"]]);
  expect(await homeText(page, kindTab("document"))).toBe("文書はサブペインに開きます");
  expect(await homes(page)).toEqual({ document: "sub" });
  await paneOf(page, kindTab("document")).locator(".nd-layout-menu > .nd-menu-button").click();
  const { violations } = await new AxeBuilder({ page }).include(".nd-panels-root").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  await page.keyboard.press("Escape");

  // 動かした文書を閉じて読み直しても、次の文書はサブペインに開く
  await closeTab(page, "document");
  await expect(layoutTab(page, "document")).toHaveCount(0);
  await page.goto(`${DUMMY}${API}`);
  await expect.poll(() => panes(page)).toEqual([["session"], ["chat"], ["progress", "document"]]);
  // 会話・設定・承認待ちの詳細は、メインペインのまま
  await openSettings(page);
  await openMaterial(page);
  await expect.poll(() => panes(page)).toEqual([["approvals"], ["chat", "settings", "waiting"], ["progress", "document"]]);
});

test("承認待ちの詳細はメインペインに開き、会話のタブを 1 回押すと会話へ戻る。サブペインへ動かすと会話と並び、次の詳細もそこに開く", async ({ page }) => {
  await openTalk(page);
  await openMaterial(page);
  await expect.poll(() => panes(page)).toEqual([["approvals"], ["chat", "waiting"], ["progress"]]);
  await expect(flow(page)).toHaveCount(0);
  await layoutTab(page, "chat").click();
  await expect(flow(page)).toBeVisible();

  await moveTo(page, kindTab("waiting"), "sub");
  await expect.poll(() => panes(page)).toEqual([["approvals"], ["chat"], ["progress", "waiting"]]);
  const material = page.locator('[data-panel-host="waiting"] [data-material]');
  await expect(flow(page)).toBeVisible();
  await expect(material).toBeVisible();
  // 狭いペインでも、資料は横へはみ出さない
  expect(await page.locator('.nd-panels [data-panel-host="waiting"] .nd-body').evaluate((body) => body.scrollWidth - body.clientWidth)).toBeLessThanOrEqual(0);
  expect(await homeText(page, kindTab("waiting"))).toBe("承認待ちの詳細はサブペインに開きます");
  expect(await homes(page)).toEqual({ waiting: "sub" });
  // 動かしたタブは固定され、次の詳細はその隣に開く
  await page.locator('.nd-side-approvals [data-section="waiting"] [data-row] a').nth(1).click();
  await expect.poll(() => panes(page)).toEqual([["approvals"], ["chat"], ["progress", "waiting", "waiting"]]);
  await expect(flow(page)).toBeVisible();
});

test("会話をサブペインへ動かすと、次の会話はサブペインに開き、メインペインに残ったプレビューのタブは閉じる。タブの順を変えただけでは出現場所を変えない", async ({ page }) => {
  const [first, second, third] = await openTalk(page);
  await layoutTab(page, "chat").dblclick();
  await talks(page).nth(1).click();
  await expect(page.locator(`${chatTab(second)}[data-preview="true"]`)).toHaveCount(1);
  // 同じペインの中で並べ替えても、出現場所は初期値のまま
  await page.locator(`.dv-tab:has(${chatTab(first)})`).dragTo(paneOf(page, chatTab(first)).locator(".dv-void-container"));
  await expect.poll(() => paneOf(page, chatTab(first)).locator("[data-layout-panel]").last().getAttribute("data-layout-panel")).toContain(idOf(first));
  expect(await homes(page)).toEqual({});

  // 1 つ目だけをドラッグでサブペインへ動かす。2 つ目はプレビューのままメインペインに残る
  await page.locator(`.dv-tab:has(${chatTab(first)})`).dragTo(paneOf(page, kindTab("progress")).locator(".dv-void-container"));
  await expect.poll(() => panes(page)).toEqual([["session"], ["chat"], ["progress", "chat"]]);
  await expect(page.locator(`${chatTab(second)}[data-preview="true"]`)).toHaveCount(1);
  expect(await homes(page)).toEqual({ chat: "sub" });

  // 開いている会話は、メインペインにあってもそのタブへ移る
  await talks(page).nth(1).click();
  await expect(page).toHaveURL(new RegExp(`${idOf(second)}$`));
  await expect.poll(() => panes(page)).toEqual([["session"], ["chat"], ["progress", "chat"]]);

  // 3 つ目はサブペインに開き、前のペインのプレビューのタブは閉じる
  await talks(page).nth(2).click();
  await expect(page).toHaveURL(new RegExp(`${idOf(third)}$`));
  await expect(page.locator(chatTab(second))).toHaveCount(0);
  await expect.poll(() => panes(page)).toEqual([["session"], ["progress", "chat", "chat"]]);
  await page.reload();
  await expect.poll(() => panes(page)).toEqual([["session"], ["progress", "chat", "chat"]]);
});

test("「初めの配置に戻す」で、タブは減らずに初期値のペインへ戻り、閉じた進捗が開き、会話にフォーカスが移る。次からも初期値のペインに開く", async ({ page }) => {
  const [first] = await openTalk(page);
  await page.goto(`${DUMMY}${DESIGN}`);
  await moveTo(page, kindTab("document"), "sub");
  await openSettings(page);
  await moveTo(page, kindTab("settings"), "terminal");
  await moveTo(page, kindTab("chat"), "sub");
  await closeTab(page, "progress");
  // サブペインを広げ、最大化したまま戻す
  const sash = page.locator('.nd-panels .dv-sash[role="separator"]').last();
  await sash.focus();
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => panes(page)).toEqual([["session"], ["settings"], ["document", "chat"]]);
  expect(await homes(page)).toEqual({ document: "sub", settings: "terminal", chat: "sub" });
  await layoutTab(page, "settings").click();
  await expect(page).toHaveURL(/\/me$/);
  await paneOf(page, kindTab("settings")).locator(".nd-layout-menu > .nd-menu-button").click();
  await page.locator('.nd-layout-menu [data-control="maximize"]').click();

  await reset(page, kindTab("settings"));
  await expect.poll(async () => (await panes(page)).map((kinds) => [...kinds].sort())).toEqual([["session"], ["chat", "document", "settings"], ["progress"]]);
  await expect(page).toHaveURL(new RegExp(`${idOf(first)}$`));
  await expect(layoutTab(page, "chat")).toHaveClass(/dv-active-tab/);
  await expect(flow(page)).toBeVisible();
  await expect.poll(async () => Math.round((await paneOf(page, kindTab("progress")).boundingBox())!.width)).toBe(360);
  expect(await homes(page)).toEqual({});

  // 戻した配置は読み直しても残り、次の文書もメインペインに開く
  await page.reload();
  await expect(layoutTab(page, "document")).toHaveCount(1);
  await page.goto(`${DUMMY}${API}`);
  await expect(layoutTab(page, "document")).toHaveCount(2);
  await expect(paneOf(page, kindTab("chat")).locator(kindTab("document"))).toHaveCount(2);
});

test("800 px で開いても戻しても、1280 px の出現場所と並びは変わらない", async ({ page }) => {
  await openTalk(page);
  await openSettings(page);
  await moveTo(page, kindTab("settings"), "sub");
  await closeTab(page, "settings");
  await expect.poll(() => panes(page)).toEqual([["session"], ["chat"], ["progress"]]);
  const kept = { settings: "sub" };
  expect(await homes(page)).toEqual(kept);

  await page.setViewportSize({ width: 800, height: 800 });
  await expect.poll(() => panes(page)).toEqual([["session"], ["chat", "progress"]]);
  await openSettings(page);
  await expect.poll(() => panes(page)).toEqual([["session"], ["chat", "progress", "settings"]]);
  // 2 列の形の「⋯」には、出現場所を出さない
  await paneOf(page, kindTab("settings")).locator(".nd-layout-menu > .nd-menu-button").click();
  await expect(page.locator('[data-part="panel-home"]')).toHaveCount(0);
  await page.keyboard.press("Escape");
  // 戻すと、閉じた進捗が開いて会話を選び、設定のタブは残る
  await closeTab(page, "progress");
  await reset(page, kindTab("settings"));
  await expect.poll(() => panes(page)).toEqual([["session"], ["chat", "settings", "progress"]]);
  await expect(layoutTab(page, "chat")).toHaveClass(/dv-active-tab/);
  expect(await homes(page)).toEqual(kept);

  // 800 px で開いた設定は、広げると覚えた出現場所（サブペイン）に入る
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(() => panes(page)).toEqual([["session"], ["chat"], ["progress", "settings"]]);
  expect(await homes(page)).toEqual(kept);
});

test("別のペインの、隠れているタブを押すと、1 回でそのタブへ移り、URL もその中身を指す", async ({ page }) => {
  const [first] = await openTalk(page);
  await openMaterial(page);
  await openSettings(page);
  // メインペインは会話・承認待ちの詳細・設定の 3 つのタブ。サブペインの進捗へ移っても、メインペインで見ていたタブは替わらない
  for (const [shown, url, body] of [
    ["settings", /\/me$/, '[data-panel-host="settings"] .nd-settings'],
    ["waiting", /\/approvals\?item=/, '[data-panel-host="waiting"] [data-material]'],
  ] as const) {
    await layoutTab(page, shown).click();
    await expect(page).toHaveURL(url);
    await layoutTab(page, "progress").click();
    await expect(page).toHaveURL(/\?panel=queue$/);
    await expect(page.locator(body)).toBeVisible();
    await layoutTab(page, "chat").click();
    await expect(page).toHaveURL(new RegExp(`${idOf(first)}$`));
    await expect(flow(page)).toBeVisible();
  }
  await expect.poll(() => panes(page)).toEqual([["approvals"], ["chat", "waiting", "settings"], ["progress"]]);
});

test("英語でも、「⋯」に今の出現場所が出る。承認待ちの詳細と文書の名前も英語で出る", async ({ browser }) => {
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 800 } });
  await openTalk(page);
  expect(await homeText(page, kindTab("chat"))).toBe("Conversation opens in Main pane");
  await openMaterial(page);
  expect(await homeText(page, kindTab("waiting"))).toBe("Request detail opens in Main pane");
  await page.goto(`${DUMMY}${DESIGN}`);
  await expect(page.locator(".nd-docs-body")).toBeVisible();
  expect(await homeText(page, kindTab("document"))).toBe("Document opens in Main pane");
  await page.close();
});
