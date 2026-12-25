import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { showDocumentList } from "./support/document-panel.ts";
import { layoutTab, panelToggle } from "./support/panel.ts";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 文書のパネル（docs/nd-factory/panel-layout-documents.md の「文書を開いたとき」「変えない守り」、#1646・#2167）。1024 px 以上で、会話の共有文書の URL を会話と同じペインのタブで開く・
// R22 の URL を直に開く・HTML の文書を別のオリジンの枠で動かす・プレビューのタブで開いて次の文書と入れ替わる・固定した 2 つの文書をタブで並べる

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
    JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:01.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: `比較をまとめました\n\n${new URL(docs(`doc=${REPORT}`), baseURL).href}\n\n${new URL(DESIGN, baseURL).href}` }] } }),
  ]);
  const set = { project_id: PROJECT, branch: "main", commit: COMMIT, committed_at: AT, pull_request: null, outline_errors: [], truncated: false, untitled: 0 };
  const body = { project_id: PROJECT, commit: COMMIT };
  world.replies = {
    "projects.list": listOf([{ project_id: PROJECT, team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a031", name: "acme-web", shared_document_repository: null }]),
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
const previews = (page: Page) => page.locator('.nd-panels [data-layout-tab="document"][data-preview="true"]');
const documentList = (page: Page) => page.getByRole("navigation", { name: "文書の一覧" });
const listRow = (page: Page, name: string) => documentList(page).getByRole("link", { name });
const talkLink = (page: Page, to: string) => flow(page).locator(`a[href$="${to}"]`);
const urlEnd = (to: string) => new RegExp(`${to.replace("?", "\\?")}$`);
const flow = (page: Page) => page.locator("main .nd-chat-flow");
const shownBody = (page: Page) => page.locator(".nd-docs-body");
const boxOf = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())!;
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

/** サイドバーに文書の一覧を出し、プロジェクトを選ぶ。この会話には、プロジェクトの分かるセッションのコンテナが無い */
async function openList(page: Page): Promise<void> {
  await showDocumentList(page);
  await documentList(page).getByLabel("プロジェクト", { exact: true }).selectOption({ label: "acme-web" });
}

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
    await expect(pane.locator("[data-layout-tab]")).toHaveText([/./, "2 案の比較"]);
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

test("R22 の URL を直に開くと、その文書のタブだけを開き、読み直しても残る", async ({ page, baseURL }) => {
  await serveLocal(page, worldOf(baseURL));
  await signIn(page, DESIGN);
  await expect(shownBody(page)).toContainText("設計の題");
  await expect(tabs(page)).toHaveText(["設計"]);
  await expect(page.locator('.nd-panels [data-layout-tab="page"]')).toHaveCount(0);
  await expect(page.locator('.nd-panels .dv-groupview:has([data-layout-tab="document"]) [data-layout-tab]')).toHaveText(["設計"]);
  // 左の列はセッションの一覧のまま
  await expect(page.locator(".nd-sessions")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "文書の一覧" })).toHaveCount(0);
  await page.reload();
  await expect(shownBody(page)).toContainText("設計の題");
  await expect(tabs(page)).toHaveText(["設計"]);
  // 題は覚えない
  expect(await page.evaluate(() => localStorage.getItem("nd-panel-layout"))).not.toContain("設計");
  const { violations } = await new AxeBuilder({ page }).include(".nd-panels-root").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
});

test("一覧から選んだ 2 つの文書をタブで並べ、片方をサブペインへ動かして同時に読める。読んでいた位置は、タブを移っても残る", async ({ page, baseURL }) => {
  await serveLocal(page, worldOf(baseURL));
  await signIn(page, DESIGN);
  await expect(shownBody(page)).toContainText("設計の題");
  const scrolled = () => page.locator(".nd-panels .nd-body:has(.nd-docs-body)").evaluate((body) => Math.round(body.scrollTop));
  await page.locator(".nd-panels .nd-body:has(.nd-docs-body)").evaluate((body) => body.scrollTo(0, 500));
  await expect.poll(scrolled).toBe(500);
  // 固定すると、次の文書と入れ替わらない
  await tabOf(page, "設計").dblclick();
  await expect(previews(page)).toHaveCount(0);
  await openList(page);
  await listRow(page, "計画").click();
  await expect(shownBody(page)).toContainText("計画の題");
  await expect(tabs(page)).toHaveText(["設計", "計画"]);
  await tabOf(page, "設計").click();
  await expect(page).toHaveURL(new RegExp(`${DESIGN.replace("?", "\\?")}$`));
  await expect(shownBody(page)).toContainText("設計の題");
  await expect.poll(scrolled).toBe(500);
  // 「⋯」の「サブペインへ移す」で、2 つを並べる
  const group = page.locator('.nd-panels .dv-groupview:has([data-layout-tab="document"])');
  await group.locator(".nd-layout-menu > .nd-menu-button").click();
  await group.locator('[data-control="move-to-sub"]').click();
  await expect(shownBody(page)).toHaveCount(2);
  await expect(shownBody(page).filter({ hasText: "設計の題" })).toBeVisible();
  await expect(shownBody(page).filter({ hasText: "計画の題" })).toBeVisible();
  // フォーカスは動かした文書に残る。もう一方を押すと、URL がその文書になる
  await tabOf(page, "計画").click();
  await expect(page).toHaveURL(/path=docs%2Fplan\.md$/);
  // 本文のリンクで開いている文書を指すと、そのタブへ移る。「戻る」で前の文書に戻る
  await shownBody(page).getByRole("link", { name: "設計へ" }).click();
  await expect(page).toHaveURL(new RegExp(`${DESIGN.replace("?", "\\?")}$`));
  await expect(tabs(page)).toHaveCount(2);
  await page.goBack();
  await expect(page).toHaveURL(/path=docs%2Fplan\.md$/);
  // 閉じると残った文書へ移り、最後の文書を閉じると最初のページへ移る。サイドバーの文書の一覧は残る
  for (const title of ["計画", "設計"]) await tabOf(page, title).locator(".dv-default-tab-action").click();
  await expect(tabs(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("navigation", { name: "文書の一覧" })).toBeVisible();
  expect(await noOverflow(page)).toBe(true);
});

test("一覧・会話のリンク・URL のどれから開いてもプレビューのタブになり、次の文書と入れ替わる。「戻る」で前の文書へ戻り、会話のリンクではサイドバーが替わらず、会話へ戻ると書きかけの文が残る", async ({ page, baseURL }) => {
  await serveLocal(page, worldOf(baseURL));
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText("発言 1");
  await page.locator(".nd-composer textarea").fill("書きかけの指示");

  // 会話のリンク。サイドバーはセッションの一覧のまま
  await talkLink(page, DESIGN).click();
  await expect(shownBody(page)).toContainText("設計の題");
  await expect(tabs(page)).toHaveText(["設計"]);
  await expect(previews(page)).toHaveCount(1);
  expect(await tabOf(page, "設計").locator(".dv-default-tab-content").evaluate((e) => getComputedStyle(e).fontStyle)).toBe("italic");
  await expect(page.locator(".nd-sessions")).toBeVisible();
  await expect(documentList(page)).toHaveCount(0);

  // 会話は同じペインで隠れるが、フォーカスは文書へ移る
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-panel-host="document"]') != null)).toBe(true);

  // 会話のタブを 1 回押すと戻り、書きかけが残る
  await layoutTab(page, "chat").click();
  await expect(page).toHaveURL(urlEnd(urlOf()));
  await expect(page.locator(".nd-composer textarea")).toHaveValue("書きかけの指示");
  await talkLink(page, `doc=${REPORT}`).click();
  await expect(tabs(page)).toHaveText(["2 案の比較"]);
  await expect(previews(page)).toHaveCount(1);
  await expect(page.locator(".nd-sessions")).toBeVisible();

  // 一覧の行と、文書の中のリンク
  await openList(page);
  await listRow(page, "計画").click();
  await expect(shownBody(page)).toContainText("計画の題");
  await expect(tabs(page)).toHaveText(["計画"]);
  await shownBody(page).getByRole("link", { name: "設計へ" }).click();
  await expect(shownBody(page)).toContainText("設計の題");
  await expect(tabs(page)).toHaveText(["設計"]);
  await expect(previews(page)).toHaveCount(1);

  // 入れ替わって閉じた文書も、「戻る」で開き直す
  await page.goBack();
  await expect(page).toHaveURL(/path=docs%2Fplan\.md$/);
  await expect(shownBody(page)).toContainText("計画の題");
  await expect(tabs(page)).toHaveText(["計画"]);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`doc=${REPORT}$`));
  await expect(tabs(page)).toHaveText(["2 案の比較"]);

  // URL。読み直してもプレビューのままで、次の文書と入れ替わる
  await page.goto(DESIGN);
  await expect(shownBody(page)).toContainText("設計の題");
  await expect(tabs(page)).toHaveText(["設計"]);
  await expect(previews(page)).toHaveCount(1);
  await expect(layoutTab(page, "chat")).toHaveCount(1);
});

test("行かタブのダブルクリックか、ほかのペインへ動かすと固定し、次の文書と入れ替わらない", async ({ page, baseURL }) => {
  await serveLocal(page, worldOf(baseURL));
  await signIn(page, urlOf());
  await openList(page);
  // 行のダブルクリックは、開くと同時に固定する
  await listRow(page, "設計").dblclick();
  await expect(tabs(page)).toHaveText(["設計"]);
  await expect(previews(page)).toHaveCount(0);
  await listRow(page, "計画").click();
  await expect(tabs(page)).toHaveText(["設計", "計画"]);
  await expect(previews(page)).toHaveText(["計画"]);
  // タブのダブルクリックは固定だけで、ペインを最大化しない
  await tabOf(page, "計画").dblclick();
  await expect(previews(page)).toHaveCount(0);
  await expect(documentList(page)).toBeVisible();

  // 共有文書の行を開き、サブペインへ動かして固定する。次の文書はサブペインに開き、動かした文書は残る
  await listRow(page, "2 案の比較").click();
  await expect(previews(page)).toHaveText(["2 案の比較"]);
  const paneOf = (title: string) => page.locator(".nd-panels .dv-groupview").filter({ has: page.locator('[data-layout-tab="document"]', { hasText: title }) });
  await paneOf("2 案の比較").locator(".nd-layout-menu > .nd-menu-button").click();
  await page.locator('[data-control="move-to-sub"]').click();
  await expect(paneOf("2 案の比較").locator("[data-layout-tab]")).toHaveText(["2 案の比較"]);
  await expect(previews(page)).toHaveCount(0);
  await tabOf(page, "計画").click();
  await tabOf(page, "計画").locator(".dv-default-tab-action").click();
  await listRow(page, "計画").click();
  await expect(previews(page)).toHaveText(["計画"]);
  await expect(paneOf("計画").locator("[data-layout-tab]")).toHaveText(["2 案の比較", "計画"]);
});

test("サブペインへ動かした HTML の文書は、会話のタブを選んでも動いたままで、同じペインのほかの文書を選ぶと止まる", async ({ page, baseURL }) => {
  await serveLocal(page, worldOf(baseURL));
  await signIn(page, urlOf());
  await talkLink(page, `doc=${REPORT}`).click();
  await expect(tabOf(page, "2 案の比較")).toBeVisible();
  await page.locator('.nd-panels .dv-groupview:has([data-layout-tab="document"]) .nd-layout-menu > .nd-menu-button').click();
  await page.locator('[data-control="move-to-sub"]').click();
  await page.getByRole("button", { name: "動かす" }).click();
  const still = page.frameLocator("iframe.nd-docs-html");
  const live = still.frameLocator("iframe");
  await expect(live.locator("#out")).toHaveText("動いた");
  await layoutTab(page, "chat").click();
  await expect(page).toHaveURL(urlEnd(urlOf()));
  await expect(live.locator("#out")).toHaveText("動いた");
  await talkLink(page, DESIGN).click();
  await expect(shownBody(page)).toContainText("設計の題");
  await tabOf(page, "2 案の比較").click();
  await expect(still.locator("#out")).toHaveText("止まっています");
});

test("HTML の文書は、パネルの中でも別のオリジンの枠で描き、押した間だけ動く。ほかのタブへ移ると止まる", async ({ page, baseURL }) => {
  await serveLocal(page, worldOf(baseURL));
  await signIn(page, urlOf());
  await flow(page).getByRole("link", { name: REPORT }).click();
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
  // サイドバーの一覧を出すだけでは止まらない
  await showDocumentList(page);
  await expect(live.locator("#out")).toHaveText("動いた");
  await layoutTab(page, "chat").click();
  await expect(page.locator("iframe.nd-docs-html")).toHaveCount(0);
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
  await expect(page.locator('.nd-panels [data-layout-tab="page"]')).toHaveCount(1);
  await expect(page).toHaveURL(/\/me$/);
  await settingsTab.locator(".dv-default-tab-action").click();
  await expect(settingsTab).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
  await expect(tabs(page)).toHaveCount(0);
});
