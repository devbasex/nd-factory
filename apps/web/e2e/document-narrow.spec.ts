import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { API, docs, talkTo, WEB, worldOf } from "./support/document-list-world.ts";
import { type LocalWorld, pushLines, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";
import { layoutTab } from "./support/panel.ts";

// 狭い幅の文書（docs/nd-factory/panel-layout-documents.md の「狭い幅の文書」、#2168）。640〜1023 px は一覧と文書を 2 列に並べ、640 px 未満は 1 つずつ出す

const list = (page: Page, name = "文書の一覧") => page.getByRole("navigation", { name });
const rows = (page: Page) => list(page).locator('[data-section="repository"] li a');
const row = (page: Page, name: string) => list(page).getByRole("link", { name, exact: true });
const field = (page: Page) => list(page).getByLabel("プロジェクト", { exact: true });
const body = (page: Page) => page.locator(".nd-docs-body");
const main = (page: Page) => page.locator("main");
const backLink = (page: Page) => main(page).getByRole("link", { name: "一覧へ戻る", exact: true });
const bandItems = (page: Page) => page.locator(".nd-band > *").filter({ visible: true });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const docsUrl = (project: string, query = "") => new RegExp(`${docs(project, query).replace("?", "\\?")}$`);
const DESIGN = "repo=acme%2Fweb&path=docs%2Fdesign.md";
const PLAN = "repo=acme%2Fweb&path=docs%2Fplan.md";

async function open(page: Page, path: string, world: LocalWorld = worldOf()): Promise<void> {
  await serveLocal(page, world);
  await signIn(page, path);
}
/** 会話から、下端の「リポジトリ」と、その上の「文書」で一覧を開く */
async function openFromWorkspace(page: Page): Promise<void> {
  await page.locator(".nd-band").getByRole("link", { name: "リポジトリ", exact: true }).click();
  await main(page).getByRole("link", { name: "文書", exact: true }).click();
}
async function expectClean(page: Page): Promise<void> {
  expect(await smallTargets(page)).toEqual([]);
  expect(await fits(page)).toBe(true);
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test.describe("800 px", () => {
  test.use({ viewport: { width: 800, height: 800 } });

  test("一覧と文書が 2 列に並び、ペインは増えない。文書は会話と同じペインのタブで開き、タブで会話へ戻る", async ({ page }) => {
    const panes = page.locator(".nd-panels .dv-groupview").filter({ visible: true });
    await open(page, talkTo(0));
    await expect(main(page).locator(".nd-chat-flow")).toContainText("発言 1");
    await page.getByRole("toolbar", { name: "アクティビティバー" }).getByRole("button", { name: "文書", exact: true }).click();
    await expect(rows(page)).toHaveText(["計画", "設計"]);
    await expect(panes).toHaveCount(2);
    for (const name of ["設計", "計画"]) {
      await row(page, name).click();
      await expect(body(page)).toContainText(name === "設計" ? "docs/design.md の本文" : "docs/plan.md の本文");
      await expect(rows(page)).toHaveText(["計画", "設計"]);
      await expect(panes).toHaveCount(2);
    }
    const [side, text] = [(await list(page).boundingBox())!, (await body(page).boundingBox())!];
    expect(text.x).toBeGreaterThanOrEqual(side.x + side.width);
    expect(await fits(page)).toBe(true);
    // 一覧が見えているので、戻るリンクは出さない
    await expect(backLink(page)).toHaveCount(0);
    await expect(page.locator('.dv-groupview:has([data-layout-tab="document"]) [data-layout-tab="chat"]')).toHaveCount(1);
    await layoutTab(page, "chat").click();
    await expect(main(page).locator(".nd-chat-flow")).toContainText("発言 1");
  });
});

test.describe("390 px", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("リポジトリの上の「文書」から一覧を開き、文書を読んで「一覧へ戻る」で戻り、次の文書を開く。下端の帯は 3 つのまま", async ({ page }) => {
    await open(page, talkTo(0));
    await expect(main(page).locator(".nd-chat-flow")).toContainText("発言 1");
    await openFromWorkspace(page);
    await expect(page).toHaveURL(docsUrl(WEB));
    await expect(page.getByRole("heading", { level: 1, name: "文書" })).toBeVisible();
    await expect(rows(page)).toHaveText(["計画", "設計"]);
    await expect(field(page).locator("option:checked")).toHaveText("今見ている会話に合わせる（acme-web）");
    await expect(bandItems(page)).toHaveCount(3);
    await expectClean(page);

    await row(page, "設計").click();
    await expect(page).toHaveURL(docsUrl(WEB, DESIGN));
    await expect(body(page)).toContainText("docs/design.md の本文");
    await expect(list(page)).toHaveCount(0);
    await expect(backLink(page)).toHaveText("← 一覧");
    // 戻るリンクは、題と同じ行の左にある
    const [link, title] = [(await backLink(page).boundingBox())!, (await page.getByRole("heading", { level: 1 }).boundingBox())!];
    expect(link.x + link.width).toBeLessThanOrEqual(title.x);
    expect(Math.min(link.y + link.height, title.y + title.height)).toBeGreaterThan(Math.max(link.y, title.y));
    await expect(bandItems(page)).toHaveCount(3);
    await expectClean(page);

    await backLink(page).click();
    await expect(rows(page)).toHaveText(["計画", "設計"]);
    await expect(body(page)).toHaveCount(0);
    await row(page, "計画").click();
    await expect(page).toHaveURL(docsUrl(WEB, PLAN));
    await expect(body(page)).toContainText("docs/plan.md の本文");
    await expect(bandItems(page)).toHaveCount(3);
  });

  test("一覧はブラウザーの「戻る」1 回でリポジトリへ戻り、リポジトリと版を替えても履歴は増えない。版は文書と「一覧へ戻る」に引き継ぐ", async ({ page }) => {
    await open(page, talkTo(0));
    await expect(main(page).locator(".nd-chat-flow")).toContainText("発言 1");
    await openFromWorkspace(page);
    await list(page).getByLabel("リポジトリ", { exact: true }).selectOption("acme/ui");
    await expect(rows(page)).toHaveText(["ボタン"]);
    await list(page).getByLabel("リポジトリ", { exact: true }).selectOption("acme/web");
    await expect(rows(page)).toHaveText(["計画", "設計"]);
    await list(page).getByText("バージョンを選ぶ").click();
    await list(page).getByLabel("指定方法").selectOption("tag");
    await list(page).getByLabel("タグの名前").fill("v1.0");
    await list(page).getByRole("button", { name: "このバージョンを読む" }).click();
    await expect(rows(page)).toHaveText(["設計 v1.0"]);
    await rows(page).click();
    await expect(page.locator(".nd-docs-version")).toContainText("v1.0");
    await backLink(page).click();
    await expect(rows(page)).toHaveText(["設計 v1.0"]);

    // 共有文書を開いて戻っても、選んだ版のまま
    await list(page).locator('[data-section="shared"] li a').click();
    await expect(page.getByRole("heading", { level: 1, name: "共有文書" })).toBeVisible();
    await backLink(page).click();
    await expect(rows(page)).toHaveText(["設計 v1.0"]);
    for (let i = 0; i < 5; i += 1) await page.goBack();
    await expect(page.getByRole("heading", { level: 1, name: "リポジトリ: 会話 1" })).toBeVisible();
  });

  test("会話のリンクから直に文書を開いても、「一覧へ戻る」でその文書のプロジェクトの一覧へ行け、「戻る」で会話へ戻る", async ({ page, baseURL }) => {
    const world = worldOf();
    const to = docs(API, "repo=acme%2Fapi&path=docs%2Fapi.md");
    pushLines(world, [JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:01.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: new URL(to, baseURL).href }] } })]);
    await open(page, talkTo(0), world);
    await main(page).locator(".nd-chat-flow").getByRole("link").click();
    await expect(page).toHaveURL(docsUrl(API, "repo=acme%2Fapi&path=docs%2Fapi.md"));
    await expect(body(page)).toContainText("docs/api.md の本文");
    await page.goBack();
    await expect(main(page).locator(".nd-chat-flow")).toContainText("発言 1");
    await page.goForward();
    await backLink(page).click();
    await expect(rows(page)).toHaveText(["API の一覧"]);
    await expect(field(page).locator("option:checked")).toHaveText("acme-api");
    await expect(bandItems(page)).toHaveCount(3);
    // リンクで開いただけでは、一覧のプロジェクトを選んだことにしない
    await openFromWorkspace(page);
    await expect(page).toHaveURL(docsUrl(WEB));
  });

  test("会話を開いたことが無ければ、URL を変えずにプロジェクトを選ばせ、選ぶとその一覧の URL になる。会話に合わせ直すこともできる", async ({ page }) => {
    await open(page, "/approvals");
    await openFromWorkspace(page);
    await expect(main(page).locator('[data-guide="project"]')).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    await expect(bandItems(page)).toHaveCount(3);
    await expectClean(page);
    await field(page).selectOption({ label: "acme-api" });
    await expect(page).toHaveURL(docsUrl(API));
    await expect(rows(page)).toHaveText(["API の一覧"]);
    await field(page).selectOption({ index: 0 });
    await expect(main(page).locator('[data-guide="project"]')).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
  });

  test("検索・コマンドの「（プロジェクト名）の文書」からも一覧を開く", async ({ page }) => {
    await open(page, talkTo(0));
    await page.locator('[data-nav="search"]').click();
    await page.getByRole("dialog").getByRole("combobox").fill("acme-api の文書");
    await page.getByRole("dialog").getByRole("option", { name: "acme-api の文書" }).click();
    await expect(page).toHaveURL(docsUrl(API));
    await expect(rows(page)).toHaveText(["API の一覧"]);
  });

  test("英語でも、一覧の入口と戻るリンクが英語で出て、幅からはみ出さない", async ({ page }) => {
    const world = worldOf();
    world.replies["users.get"] = { ok: true, item: { ...SELF, locale: "en" } };
    await open(page, docs(WEB, DESIGN), world);
    const back = main(page).getByRole("link", { name: "Back to the list", exact: true });
    await expect(back).toHaveText("← List");
    expect(await fits(page)).toBe(true);
    await page.locator('.nd-band [data-nav="workspace"]').click();
    await main(page).getByRole("link", { name: "Documents", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Documents" })).toBeVisible();
    expect(await fits(page)).toBe(true);
  });
});
