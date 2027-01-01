import teamsListDoc from "@nd-factory/contracts/generated/dummy/teams.list.json" with { type: "json" };
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { helpPage } from "@nd-factory/contracts/help";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { layoutTab } from "./support/panel.ts";

// ヘルプ（docs/nd-factory/help.md）。ヘッダーから開くパネルと、サインインの前のページ。幅は、テストの中で決める

const DUMMY = "http://localhost:4174";
const PC = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const DRAFT = "書きかけの指示";
const { documents } = helpPage.parse(JSON.parse(readFileSync(new URL("../../../docs/nd-factory/help-page.json", import.meta.url), "utf8")));

const entry = (page: Page) => page.locator('.nd-header [data-nav="help"]');
const help = (page: Page) => page.locator(".nd-help");
const title = (page: Page) => help(page).getByRole("heading", { level: 1 });
const row = (page: Page, id: string) => help(page).locator(`[data-help="${id}"]`);
const draft = (page: Page) => page.locator(".nd-composer textarea");
const pathOf = (page: Page) => decodeURIComponent(new URL(page.url()).pathname + new URL(page.url()).hash);
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
// 読んでいる欄の位置。640 px 以上ではパネルの中の欄、ほかではページ
const scrollTop = (page: Page) => help(page).evaluate((element) => (element.closest(".nd-panels .nd-body") ?? document.scrollingElement!).scrollTop);
// 図は後から描かれて高さが変わるので、読んでいた位置は、欄の位置の数でなく、本文の見出しの見える高さで比べる
const headingTop = (page: Page) => help(page).locator("article h2").nth(1).evaluate((element) => element.getBoundingClientRect().top);
const expectReading = async (page: Page, top: number) => {
  await expect(help(page).locator('[data-diagram="drawn"] img')).toBeVisible();
  await expect.poll(async () => Math.abs((await headingTop(page)) - top)).toBeLessThanOrEqual(1);
};
// 絞った結果は、全部の文書を検索で見る形にし終えてから出る。かかる時間は文書の量と CI の機械の速さで決まるので、1 つの操作の待ち（5 秒）では見ない
const SEARCH_READY_MS = 20_000;
const expectHits = (page: Page) => expect(help(page).getByRole("status")).toHaveText(/^\d+ 件の文書$/, { timeout: SEARCH_READY_MS });

/** 会話を開き、送らずに文を書く。返すのは会話のパス */
async function writeDraft(page: Page): Promise<string> {
  await page.goto(`${DUMMY}/`);
  const href = (await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href"))!;
  await page.goto(`${DUMMY}${href}`);
  await draft(page).fill(DRAFT);
  return href;
}

for (const [name, size] of Object.entries({ "PC の幅": PC, "390 px": PHONE })) {
  test(`${name}: 1 回の操作で開き、文書を読んで目次へ戻れ、閉じると元の会話と書きかけの文が残っている`, async ({ page }) => {
    await page.setViewportSize(size);
    const chat = await writeDraft(page);

    await entry(page).click();
    await expect(title(page)).toHaveText("ヘルプ");
    expect(await fits(page)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
    expect(await overflowingLabels(page)).toEqual([]);
    expect((await new AxeBuilder({ page }).include(".nd-help").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations).toEqual([]);

    await row(page, "setup-manual").click();
    await expect(title(page)).toHaveText("セットアップマニュアル");
    await expect(help(page).getByText("の説明", { exact: false }).first()).toBeVisible();
    await expect(help(page).locator("article img").first()).toHaveJSProperty("complete", true);
    expect(await help(page).locator("article img").first().evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    expect(await fits(page)).toBe(true);

    await help(page).getByRole("link", { name: "← 目次" }).click();
    await expect(title(page)).toHaveText("ヘルプ");
    if (size === PC) await layoutTab(page, "help").locator(".dv-default-tab-action").click();
    else await help(page).getByRole("button", { name: "閉じる" }).click();
    await expect(help(page)).toHaveCount(0);
    await expect.poll(() => pathOf(page)).toBe(chat);
    await expect(draft(page)).toHaveValue(DRAFT);
  });
}

test("もう開いていれば、ヘッダーの「ヘルプ」でそのタブへ戻り、読んでいた文書と位置が残る。ブラウザーの「戻る」で前の文書と目次へ戻る", async ({ page }) => {
  await page.setViewportSize(PC);
  const chat = await writeDraft(page);
  await entry(page).click();
  await row(page, "development-flow").click();
  await expect(title(page)).toHaveText("開発の流れ");
  await help(page).evaluate((element) => element.closest(".nd-body")!.scrollTo(0, 600));
  await expect.poll(() => scrollTop(page)).toBeGreaterThanOrEqual(600);
  const read = await headingTop(page);

  await layoutTab(page, "chat").click();
  await expect.poll(() => pathOf(page)).toBe(chat);
  await expect(draft(page)).toHaveValue(DRAFT);
  await expect(help(page)).toHaveCount(0);

  await entry(page).click();
  await expect.poll(() => pathOf(page)).toBe("/help/development-flow");
  await expect(title(page)).toHaveText("開発の流れ");
  await expectReading(page, read);

  // 末尾のリンクまで送ると、位置が文書の端で決まり、ずれが見えない。途中を読んだまま押す
  await help(page).locator(".nd-help-steps a").first().dispatchEvent("click");
  await expect(title(page)).not.toHaveText("開発の流れ");
  await expect.poll(() => scrollTop(page)).toBe(0);
  await page.goBack();
  await expect(title(page)).toHaveText("開発の流れ");
  await expectReading(page, read);
  // タブは 1 つのままで、文書を替えても溜まらない
  await expect(layoutTab(page, "help")).toHaveCount(1);
});

test("検索・コマンドの「ヘルプを開く」でも開き、見出しの付いた URL はその見出しを出す", async ({ page }) => {
  await page.setViewportSize(PC);
  await page.goto(`${DUMMY}/`);
  await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "セッション・プロジェクト・設定・操作を探す" }).fill("ヘルプ");
  await page.keyboard.press("Enter");
  await expect(title(page)).toHaveText("ヘルプ");

  await row(page, "development-flow").click();
  const contents = help(page).locator(".nd-docs-contents");
  if ((await contents.getAttribute("open")) === null) await contents.locator("summary").click();
  const last = contents.getByRole("link").last();
  const heading = (await last.textContent())!;
  await last.click();
  await expect(help(page).locator("article").getByRole("heading", { name: heading, exact: true })).toBeInViewport();
  await page.reload();
  await expect(help(page).locator("article").getByRole("heading", { name: heading, exact: true })).toBeInViewport();
});

for (const [name, size] of Object.entries({ "PC の幅": PC, "390 px": PHONE })) {
  test(`${name}: 語で絞ると題に当たった文書が先に並び、当たった見出しへ移れる。目次へ戻っても語が残る`, async ({ page }) => {
    await page.setViewportSize(size);
    await page.goto(`${DUMMY}/help`);
    const field = help(page).getByRole("searchbox", { name: "ヘルプを検索" });
    const rows = help(page).locator("[data-help]");
    await field.fill("シークレット");
    await expectHits(page);
    // 目次では、本文だけに当たる文書（自分の Issue のマニュアル）が、題に当たる文書より先に並んでいる
    const inTitle = (await rows.locator("b").allTextContents()).map((name) => name.includes("シークレット"));
    expect(inTitle).toEqual([...inTitle].sort((a, b) => Number(b) - Number(a)));
    expect([...new Set(inTitle)]).toEqual([true, false]);
    expect(await fits(page)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
    expect((await new AxeBuilder({ page }).include(".nd-help").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations).toEqual([]);

    await field.fill("サインインの前に読む");
    await expect(row(page, "help").locator(".nd-help-heading mark")).toHaveText("サインインの前に読む");
    await row(page, "help").click();
    await expect(help(page).locator("article").getByRole("heading", { name: "サインインの前に読む", exact: true })).toBeInViewport();
    await expect.poll(() => pathOf(page)).toBe("/help/help#サインインの前に読む");

    await help(page).getByRole("link", { name: "← 目次" }).click();
    await expect(field).toHaveValue("サインインの前に読む");
    await expect(row(page, "help")).toBeVisible();
    expect(await rows.count()).toBeLessThan(documents.length);
  });
}

test("検索は nd-factory と ai-plugins の両方の文書に当たり、どちらもヘルプの中で開く", async ({ page }) => {
  await page.setViewportSize(PC);
  await page.goto(`${DUMMY}/help`);
  const field = help(page).getByRole("searchbox", { name: "ヘルプを検索" });
  const idsOf = (ndf: boolean) => documents.filter(({ repository }) => (repository !== undefined) === ndf).map(({ id }) => id);
  await field.fill("Issue");
  for (const ids of [idsOf(false), idsOf(true)]) {
    // 目次へ戻る移動は後から描かれる。行をまとめて読む前に、絞った結果が出るのを待つ
    await expectHits(page);
    const shown = await help(page).locator("[data-help]").evaluateAll((rows) => rows.map((element) => (element as HTMLElement).dataset["help"]!));
    const id = shown.find((each) => ids.includes(each))!;
    const name = (await row(page, id).locator("b").textContent())!;
    await row(page, id).click();
    await expect(title(page)).toHaveText(name);
    await help(page).getByRole("link", { name: "← 目次" }).click();
  }
});

test("NDF の使い方の 4 本が目次にあり、ヘルプのパネルの中で読めて、本文の見出しで検索に当たる", async ({ page }) => {
  await page.setViewportSize(PC);
  await page.goto(`${DUMMY}/help`);
  const field = help(page).getByRole("searchbox", { name: "ヘルプを検索" });
  for (const id of ["ndf-plan-and-run", "ndf-skills", "ndf-settings", "ndf-install-and-update"]) {
    const name = (await row(page, id).locator("b").textContent())!;
    await row(page, id).click();
    await expect(title(page)).toHaveText(name);
    await expect(page.locator(".nd-panels .nd-help article")).toBeVisible();
    // NDF の版を上げても落ちないよう、語は今の本文から取る
    const heading = (await help(page).locator("article h2").first().innerText()).trim();
    await help(page).getByRole("link", { name: "← 目次" }).click();
    await field.fill(heading);
    await expectHits(page);
    await expect(row(page, id).locator("mark").first(), `${id}: ${heading}`).toBeVisible();
    await field.fill("");
  }
});

test("サインインせず、外への通信を止めたまま、サインインのページから目次のすべての文書を読める。API は呼ばない", async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  await page.setViewportSize(PHONE);
  const { api, authorize, token } = await stubNetwork(page, { loginReady: true, finishLogin: false });
  const outside: string[] = [];
  await page.route((url) => url.origin !== new URL(baseURL!).origin, (route) => {
    outside.push(route.request().url());
    return route.abort();
  });
  await page.goto("/");
  await page.getByRole("link", { name: "ヘルプを見る" }).click();
  await expect(title(page)).toHaveText("ヘルプ");
  await expect(page.locator(".nd-header, .nd-side")).toHaveCount(0);
  expect(await help(page).locator("[data-help]").count()).toBe(documents.length);

  for (const { id } of documents) {
    const name = (await row(page, id).locator("b").textContent())!;
    await row(page, id).click();
    await expect(title(page), id).toHaveText(name);
    expect((await help(page).locator("article").innerText()).length, id).toBeGreaterThan(200);
    expect(await fits(page), id).toBe(true);
    await help(page).getByRole("link", { name: "← 目次" }).click();
    await expect(title(page)).toHaveText("ヘルプ");
  }
  expect([api.length, authorize.length, token.length, outside]).toEqual([0, 0, 0, []]);

  await page.getByRole("link", { name: "サインインへ戻る" }).click();
  await expect(page.locator('[data-state="signin"]')).toBeVisible();
});

test("設置の途中でサインインの用意がまだでも、ヘルプを直に開ける", async ({ page }) => {
  await stubNetwork(page, { loginReady: false, finishLogin: false });
  await page.goto("/help/install-setup-none");
  await expect(title(page)).toHaveText("ヘルプ");
  await expect(help(page).getByRole("status")).toContainText("この文書は見つかりません");
});

test("360 px の幅で、長いチームの名前でもヘッダーの操作が全部見えて押せる", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const [sample] = teamsListDoc.normal;
  const long = "とても長い名前のチームの開発と運用と企画と検証の担当";
  const items = sample!.items.map((team, at) => (at === 0 ? { ...team, name: long } : team));
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true, answer: (op) => (op === "teams.list" ? { status: 200, json: [{ ...sample, items }] } : undefined) });
  await signIn(page, "/");
  const teams = page.locator(".nd-teams");
  await teams.getByRole("button").first().click();
  await teams.getByRole("button", { name: long, exact: true }).last().click();
  await expect(teams.getByRole("button").first()).toContainText(long);

  expect(await fits(page)).toBe(true);
  const controls = page.locator(".nd-header > a, .nd-header > button, .nd-header > .nd-teams > button, .nd-header > .nd-account > button");
  const boxes = await controls.evaluateAll((elements) =>
    elements.map((element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      return { left, right, width: right - left, pressable: hit !== null && element.contains(hit) };
    }),
  );
  // ロゴ・チーム・検索・ヘルプ・承認待ち・人のマーク
  expect(boxes).toHaveLength(6);
  for (const [at, { left, right, width, pressable }] of boxes.entries()) {
    expect(width).toBeGreaterThanOrEqual(44);
    expect(left).toBeGreaterThanOrEqual(at === 0 ? 0 : boxes[at - 1]!.right);
    expect(right).toBeLessThanOrEqual(360);
    expect(pressable).toBe(true);
  }
  await entry(page).click();
  await expect(title(page)).toHaveText("ヘルプ");
});

test.describe("つながらないとき", () => {
  test.use({ serviceWorkers: "allow" });

  test("フロントのファイルを端末に保存した後は、一度も開いていない文書を含む目次のすべての文書を読め、本文の語での検索にも当たる", async ({ page, context }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(PHONE);
    await stubNetwork(page, { loginReady: true, finishLogin: false });
    await page.goto("/");
    // 設定の値は、フロントのファイルを保存し終えた Service Worker が書く。ヘルプはまだ開かない
    await expect.poll(() => page.evaluate(async () => (await caches.match("/config.json")) !== undefined)).toBe(true);

    await context.setOffline(true);
    await page.goto("/help");
    await expect(title(page)).toHaveText("ヘルプ");
    const field = help(page).getByRole("searchbox", { name: "ヘルプを検索" });
    for (const { id } of documents) {
      await row(page, id).click();
      const article = help(page).locator("article");
      expect((await article.innerText()).length, id).toBeGreaterThan(200);
      // 文書を直しても落ちないよう、語は今の本文から取る
      const words = (await article.locator(":scope p").first().innerText()).replace(/\s+/g, " ").trim().slice(0, 40);
      await help(page).getByRole("link", { name: "← 目次" }).click();
      await field.fill(words);
      await expectHits(page);
      await expect(row(page, id).locator("mark").first(), `${id}: ${words}`).toBeVisible();
      await field.fill("");
    }
  });
});
