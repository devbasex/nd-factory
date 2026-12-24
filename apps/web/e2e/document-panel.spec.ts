import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { showDocumentList } from "./support/document-panel.ts";
import { layoutTab, panelToggle } from "./support/panel.ts";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 文書のパネル（docs/nd-factory/panel-layout.md の「文書のパネル」、#1646）。1024 px 以上で、会話の共有文書の URL を会話と同じペインのタブで開く・
// R22 の URL を直に開く・HTML の文書を別のオリジンの枠で動かす・2 つの文書をタブで並べる

test.skip(({ viewport }) => viewport!.width < 1024, "文書を別のペインへ動かせる幅だけで見る");

type Row = Record<string, unknown>;
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const REPORT = "doc_01935b4e-7c2a-7d10-8f3e-00000000c001";
const COMMIT = "a".repeat(40);
// 90 日直していない文書は一覧で畳まれるので、今の少し前にする
const AT = new Date(Date.now() - 60_000).toISOString();
const PATHS = { design: "docs/design.md", plan: "docs/plan.md" } as const;
const docs = (query: string) => `/p/${PROJECT}/docs${query === "" ? "" : `?${query}`}`;
const DESIGN = docs("repo=acme%2Fweb&path=docs%2Fdesign.md");

const SCRIPT = "<script>try { parent.document.title; document.body.dataset.reached = 'parent'; } catch { document.body.dataset.reached = 'none'; } document.getElementById('out').textContent = '動いた';</script>";
const HTML = `<!doctype html><html><head><title>2 案の比較</title></head><body><h1>2 案の比較</h1><p id="out">止まっています</p>${SCRIPT}</body></html>`;
const LONG = Array.from({ length: 80 }, (_, i) => `段落 ${i}`).join("\n\n");

const entry = (path: string, title: string, format: string, over: Row = {}): Row => ({ kind: "document", depth: 0, title, path, format, size: 100, listed: true, changed: false, ...over });

function worldOf(baseURL: string | undefined): LocalWorld {
  const world = newWorld();
  // 会話には、エージェントが書く形（アプリのオリジンからの URL をそのまま書いた文）で共有文書の URL を置く
  pushLines(world, [
    humanLine(1),
    JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:01.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: `比較をまとめました\n\n${new URL(docs(`doc=${REPORT}`), baseURL).href}` }] } }),
  ]);
  const set = { project_id: PROJECT, branch: "main", commit: COMMIT, committed_at: AT, pull_request: null, outline_errors: [], truncated: false, untitled: 0 };
  const body = { project_id: PROJECT, commit: COMMIT };
  world.replies = {
    "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: AT, doc_branch: null, doc_paths: ["docs"] }]),
    "documents.list": (item: Row) =>
      item["repository"] === "shared_documents"
        ? listOf([{ ...set, repository: "acme/shared-documents", private: true, documents: [entry(`${PROJECT}/${REPORT}/index.html`, "2 案の比較", "html", { updated_at: AT })] }])
        : listOf([{ ...set, repository: "acme/web", documents: [entry(PATHS.design, "設計", "markdown"), entry(PATHS.plan, "計画", "markdown")] }]),
    "documents.get": (item: Row) =>
      item["document_id"] === undefined
        ? { ok: true, item: { ...body, repository: "acme/web", path: item["path"], format: "markdown", text: item["path"] === PATHS.design ? `# 設計の題\n\n[計画へ](plan.md)\n\n${LONG}` : "# 計画の題\n\n[設計へ](design.md)" } }
        : { ok: true, item: { ...body, repository: "acme/shared-documents", path: `${PROJECT}/${REPORT}/index.html`, format: "html", text: HTML, title: "2 案の比較", updated_at: AT } },
    "documents.history": { ok: true, item: { project_id: PROJECT, repository: "acme/shared-documents", document_id: REPORT, versions: [{ commit: COMMIT, committed_at: AT, deleted: false }] } },
  };
  return world;
}

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const tabs = (page: Page) => page.locator('.nd-panels [data-layout-tab="document"]');
const tabOf = (page: Page, title: string) => tabs(page).filter({ hasText: title });
const flow = (page: Page) => page.locator("main .nd-chat-flow");
const shownBody = (page: Page) => page.locator(".nd-docs-body");
const boxOf = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())!;
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

for (const width of [1024, 1280]) {
  test(`${width} px で、会話の共有文書の URL を押すと、メインペインの会話の隣のタブで広く開く。会話のタブへ戻ると URL は会話に戻り、文書は開いたまま`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 800 });
    await serveLocal(page, worldOf(baseURL));
    await signIn(page, `${urlOf()}?panel=queue`);
    await expect(page.locator(".nd-panel")).toBeVisible();
    await flow(page).getByRole("link", { name: REPORT }).click();
    await expect(page).toHaveURL(new RegExp(`/docs\\?doc=${REPORT}$`));
    await expect(page.frameLocator("iframe.nd-docs-html").getByRole("heading", { name: "2 案の比較" })).toBeVisible();
    await expect(tabOf(page, "2 案の比較")).toBeVisible();
    const pane = page.locator('.nd-panels .dv-groupview:has([data-layout-tab="document"])');
    await expect(pane.locator("[data-layout-tab]")).toHaveText([/./, "文書", "2 案の比較"]);
    await expect(pane.locator('[data-layout-tab="chat"]')).toHaveCount(1);
    const [frame, progress] = await Promise.all([boxOf(page, "iframe.nd-docs-html"), boxOf(page, ".nd-panel")]);
    expect(frame.width).toBeGreaterThanOrEqual(400);
    expect(frame.x + frame.width).toBeLessThanOrEqual(progress.x + 1);
    // 新しいタブや別のページへは移らない
    expect(page.context().pages()).toHaveLength(1);

    const before = await page.evaluate(() => history.length);
    await layoutTab(page, "chat").click();
    await expect(page).toHaveURL(new RegExp(`${urlOf()}$`));
    await expect(flow(page)).toContainText("発言 1");
    await expect(tabOf(page, "2 案の比較")).toBeVisible();
    // フォーカスの移動は履歴に積まない
    expect(await page.evaluate(() => history.length)).toBe(before);
    // 会話から進捗を開いても、どのパネルも窓の外へはみ出さない
    await panelToggle(page).click();
    await expect(page.locator(".nd-panel")).toBeVisible();
    const panel = await boxOf(page, ".nd-panel");
    expect(Math.round(panel.x + panel.width)).toBeLessThanOrEqual(width);
    expect((await boxOf(page, "main:has(.nd-chat-flow)")).width).toBeGreaterThanOrEqual(400);
  });
}

test("R22 の URL を直に開くと、文書のパネルにその文書のタブと一覧のタブを開き、読み直しても残る", async ({ page, baseURL }) => {
  await serveLocal(page, worldOf(baseURL));
  await signIn(page, DESIGN);
  await expect(shownBody(page)).toContainText("設計の題");
  await expect(tabs(page)).toHaveText(["設計"]);
  await expect(page.locator('.nd-panels [data-layout-tab="page"]')).toHaveCount(0);
  await expect(page.locator('.nd-panels .dv-groupview:has([data-layout-tab="document"]) [data-layout-tab]')).toHaveText(["文書", "設計"]);
  // 左の列はセッションの一覧のまま
  await expect(page.locator(".nd-sessions")).toBeVisible();
  await page.reload();
  await expect(shownBody(page)).toContainText("設計の題");
  await expect(tabs(page)).toHaveText(["設計"]);
  // 題は覚えない
  expect(await page.evaluate(() => localStorage.getItem("nd-panel-layout"))).not.toContain("設計");
  const { violations } = await new AxeBuilder({ page }).include(".nd-panels-root").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
});

test("文書を省いた R22 の URL は最初の文書を開き、一覧のタブに共有文書とリポジトリの文書を節に分けて並べる", async ({ page, baseURL }) => {
  await serveLocal(page, worldOf(baseURL));
  await signIn(page, docs(""));
  await expect(shownBody(page)).toContainText("設計の題");
  await expect(page).toHaveURL(new RegExp(`${DESIGN.replace("?", "\\?")}$`));
  await showDocumentList(page);
  const list = page.getByRole("navigation", { name: "文書の一覧" });
  await expect(list.locator('[data-section="shared"]').getByRole("link", { name: "2 案の比較" })).toBeVisible();
  await expect(list.locator('[data-section="repository"]').getByRole("link")).toHaveText(["設計", "計画"]);
  // 一覧を見ている間も、URL は前の文書のまま。同じ文書を選ぶとそのタブへ戻る
  await expect(page).toHaveURL(new RegExp(`${DESIGN.replace("?", "\\?")}$`));
  await list.getByRole("link", { name: "設計" }).click();
  await expect(shownBody(page)).toContainText("設計の題");
  await expect(tabs(page)).toHaveCount(1);
});

test("一覧から選んだ 2 つの文書をタブで並べ、片方をサブペインへ動かして同時に読める。読んでいた位置は、タブを移っても残る", async ({ page, baseURL }) => {
  await serveLocal(page, worldOf(baseURL));
  await signIn(page, DESIGN);
  await expect(shownBody(page)).toContainText("設計の題");
  const scrolled = () => page.locator(".nd-panels .nd-body:has(.nd-docs-body)").evaluate((body) => Math.round(body.scrollTop));
  await page.locator(".nd-panels .nd-body:has(.nd-docs-body)").evaluate((body) => body.scrollTo(0, 500));
  await expect.poll(scrolled).toBe(500);
  await showDocumentList(page);
  await page.getByRole("navigation", { name: "文書の一覧" }).getByRole("link", { name: "計画" }).click();
  await expect(shownBody(page)).toContainText("計画の題");
  await expect(tabs(page)).toHaveText(["設計", "計画"]);
  await tabOf(page, "設計").click();
  await expect(page).toHaveURL(new RegExp(`${DESIGN.replace("?", "\\?")}$`));
  await expect(shownBody(page)).toContainText("設計の題");
  await expect.poll(scrolled).toBe(500);
  // 「⋯」の「サブペインへ移す」で、2 つを並べる
  const group = page.locator('.nd-panels .dv-groupview:has([data-layout-tab="documents"])');
  await group.locator(".nd-layout-menu > .nd-menu-button").click();
  await group.locator('[data-control="move-to-sub"]').click();
  // 動かした後も、一覧のあるペインでは残った文書を選べる
  await tabOf(page, "計画").click();
  await expect(shownBody(page)).toHaveCount(2);
  await expect(shownBody(page).filter({ hasText: "設計の題" })).toBeVisible();
  await expect(shownBody(page).filter({ hasText: "計画の題" })).toBeVisible();
  await expect(page).toHaveURL(/path=docs%2Fplan\.md$/);
  // 本文のリンクで開いている文書を指すと、そのタブへ移る。「戻る」で前の文書に戻る
  await shownBody(page).getByRole("link", { name: "設計へ" }).click();
  await expect(page).toHaveURL(new RegExp(`${DESIGN.replace("?", "\\?")}$`));
  await expect(tabs(page)).toHaveCount(2);
  await page.goBack();
  await expect(page).toHaveURL(/path=docs%2Fplan\.md$/);
  // 閉じると残った文書へ移り、最後の文書を閉じると最初のページへ移る。文書の一覧のタブは残る
  for (const title of ["計画", "設計"]) await tabOf(page, title).locator(".dv-default-tab-action").click();
  await expect(tabs(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
  await showDocumentList(page);
  await expect(page.getByRole("navigation", { name: "文書の一覧" })).toBeVisible();
  expect(await noOverflow(page)).toBe(true);
});

test("HTML の文書は、パネルの中でも別のオリジンの枠で描き、押した間だけ動く。ほかのタブへ移ると止まる", async ({ page, baseURL }) => {
  await serveLocal(page, worldOf(baseURL));
  await signIn(page, docs(`doc=${REPORT}`));
  const frame = page.locator(".nd-panels iframe.nd-docs-html");
  const still = page.frameLocator("iframe.nd-docs-html");
  await expect(still.locator("#out")).toHaveText("止まっています");
  expect(await frame.getAttribute("sandbox")).not.toMatch(/allow-(scripts|same-origin|forms)/);
  await page.getByRole("button", { name: "動かす" }).click();
  const live = still.frameLocator("iframe");
  await expect(live.locator("#out")).toHaveText("動いた");
  // 枠の中から、ページの DOM に届かない
  await expect(live.locator("body")).toHaveAttribute("data-reached", "none");
  expect(await frame.getAttribute("sandbox")).toBe("allow-scripts");
  await showDocumentList(page);
  await tabOf(page, "2 案の比較").click();
  await expect(still.locator("#out")).toHaveText("止まっています");
  await expect(page.getByRole("button", { name: "動かす" })).toBeVisible();
});

test("覚えた配置の文書が見られなくなっていたら、読み直したときに配置から外す", async ({ page, baseURL }) => {
  const world = worldOf(baseURL);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await flow(page).getByRole("link", { name: REPORT }).click();
  await expect(tabOf(page, "2 案の比較")).toBeVisible();
  await layoutTab(page, "chat").click();
  await expect(page).toHaveURL(new RegExp(`${urlOf()}$`));
  const missing = { ok: false, status: 404, reason: "not_found" };
  for (const name of ["repositories.list", "documents.list", "documents.get", "documents.history"]) world.replies[name] = missing;
  await page.reload();
  await expect(flow(page)).toContainText("発言 1");
  await expect(tabs(page)).toHaveCount(0);
});

test("文書を見ている間に設定を開いても、文書のタブが残り、タブを選ぶとその文書へ、設定を閉じると前に見ていた文書へ戻る", async ({ page, baseURL }) => {
  await serveLocal(page, worldOf(baseURL));
  await signIn(page, DESIGN);
  await expect(shownBody(page)).toContainText("設計の題");
  const settingsTab = page.locator('.nd-panels [data-layout-tab="settings"]');
  const openSettings = async () => {
    const account = page.locator(".nd-account:visible");
    await account.getByRole("button").first().click();
    await account.locator('a[href="/me"]').click();
    await expect(page).toHaveURL(/\/me$/);
    await expect(page.locator('.nd-panels [data-panel-host="settings"] .nd-settings')).toBeVisible();
  };
  await openSettings();
  await expect(tabOf(page, "設計")).toHaveCount(1);
  await expect(page.locator('.nd-panels [data-layout-tab="page"]')).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);

  // 文書のタブを選ぶと URL は文書へ戻り、設定は開いたまま残る。設定のタブでまた設定へ戻る
  await tabOf(page, "設計").click();
  await expect(page).toHaveURL(new RegExp(`${DESIGN.replace(/[?]/g, "\\?")}$`));
  await expect(shownBody(page)).toContainText("設計の題");
  await settingsTab.click();
  await expect(page).toHaveURL(/\/me$/);

  await settingsTab.locator(".dv-default-tab-action").click();
  await expect(settingsTab).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${DESIGN.replace(/[?]/g, "\\?")}$`));
  await expect(shownBody(page)).toContainText("設計の題");

  // 設定を見ている間に文書のパネルを全部閉じたら、案内のページを置き、設定を閉じても閉じた文書を開き直さない
  await openSettings();
  await tabOf(page, "設計").click({ button: "middle" });
  await expect(tabs(page)).toHaveCount(0);
  await page.locator('.nd-panels [data-layout-tab="documents"]').click({ button: "middle" });
  await expect(page.locator('.nd-panels [data-layout-tab="page"]')).toHaveCount(1);
  await expect(page).toHaveURL(/\/me$/);
  await settingsTab.locator(".dv-default-tab-action").click();
  await expect(settingsTab).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
  await expect(tabs(page)).toHaveCount(0);
});
