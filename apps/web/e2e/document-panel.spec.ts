import { expect, type Page, test } from "@playwright/test";
import { showDocumentList } from "./support/document-panel.ts";
import { layoutTab, panelToggle } from "./support/panel.ts";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 文書のパネル（docs/nd-factory/panel-layout-documents.md の「文書を開いたとき」「変えない守り」、#1646・#2167）。1024 px 以上で、会話の共有文書の URL を会話と同じペインのタブで広く開く・
// 2 つの文書を並べて読み、位置が残る・HTML の文書を別のオリジンの枠で動かす。プレビューと固定・URL からの開き方・覚えた配置・設定との行き来は test/documents-app.test.tsx が見る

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

test("1024 px で、会話の共有文書の URL を押すと、メインペインの会話の隣のタブで広く開く。会話のタブへ戻ると URL は会話に戻り、文書は開いたまま", async ({ page, baseURL }) => {
  // 会話の横に進捗を並べる、いちばん狭い幅
  const width = 1024;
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
  // プレビューのタブは、題を斜めの字にする
  expect(await tabOf(page, "計画").locator(".dv-default-tab-content").evaluate((e) => getComputedStyle(e).fontStyle)).toBe("italic");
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

test("HTML の文書は、パネルの中でも別のオリジンの枠で描き、押した間だけ動く。同じペインのほかのタブへ移ると止まり、サブペインへ動かせば会話を選んでも動いたまま", async ({ page, baseURL }) => {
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

  await page.locator('.nd-panels .dv-groupview:has([data-layout-tab="document"]) .nd-layout-menu > .nd-menu-button').click();
  await page.locator('[data-control="move-to-sub"]').click();
  await page.getByRole("button", { name: "動かす" }).click();
  await expect(live.locator("#out")).toHaveText("動いた");
  await layoutTab(page, "chat").click();
  await expect(page).toHaveURL(urlEnd(urlOf()));
  await expect(live.locator("#out")).toHaveText("動いた");
  await talkLink(page, DESIGN).click();
  await expect(shownBody(page)).toContainText("設計の題");
  await tabOf(page, "2 案の比較").click();
  await expect(still.locator("#out")).toHaveText("止まっています");
});
