import { expect, type Page, test } from "@playwright/test";
import { listOf, newWorld, serveLocal } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// R22 の共有文書（docs/nd-factory/detail/documents.md の「共有文書」）。幅と、枠の中の止まりは、本物のブラウザーでだけ確かめられる

const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const [REPORT, OLD] = ["doc_01935b4e-7c2a-7d10-8f3e-00000000c001", "doc_01935b4e-7c2a-7d10-8f3e-00000000c002"];
const [LATEST, PAST] = ["a".repeat(40), "b".repeat(40)];
const TITLE = "検索の画面の 2 案を、件数と片手での操作のしやすさで見比べた報告";
const HTML = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>${TITLE}</title></head><body><h1>2 案の比較</h1><script>parent.__xss = 1</script><table><tr>${"<th>長い列の名前</th>".repeat(14)}</tr></table><p>${"長い段落。".repeat(40)}</p></body></html>`;

const at = new Date(Date.now() - 60_000).toISOString();
const entry = (id: string, title: string, updated_at: string) => ({ kind: "document", depth: 0, title, path: `${PROJECT}/${id}/index.html`, format: "html", size: 100, listed: true, changed: false, updated_at });

async function open(page: Page, query: string, over: Record<string, unknown> = {}) {
  const shared = { project_id: PROJECT, repository: "acme/shared-documents-of-the-team" };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(
    page,
    newWorld({
      replies: {
        "documents.list": listOf([
          { ...shared, branch: "main", commit: LATEST, committed_at: at, pull_request: null, documents: [entry(REPORT, TITLE, at), entry(OLD, "料金の画面の流れの図", "2025-01-01T00:00:00.000Z")], outline_errors: [], truncated: false, untitled: 0, private: false },
        ]),
        "documents.get": { ok: true, item: { ...shared, commit: LATEST, path: `${PROJECT}/${REPORT}/index.html`, format: "html", text: HTML, title: TITLE, updated_at: at } },
        "documents.history": { ok: true, item: { ...shared, document_id: REPORT, versions: [{ commit: LATEST, committed_at: at, deleted: false }, { commit: PAST, committed_at: "2026-01-01T00:00:00.000Z", deleted: false }] } },
        ...over,
      },
    }),
  );
  await signIn(page, `/p/${PROJECT}/docs?${query}`);
}

const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("文書の ID の URL で本文を読め、どの幅でも横にはみ出さない。スクリプトは動かない", async ({ page }, info) => {
  await open(page, `doc=${REPORT}`);
  const frame = page.locator("iframe.nd-docs-html");
  await expect(page.frameLocator("iframe.nd-docs-html").getByRole("heading", { name: "2 案の比較" })).toBeVisible();
  const box = (await frame.boundingBox())!;
  if (info.project.name === "phone") expect(box.width).toBeGreaterThanOrEqual(320);
  expect(box.height).toBeGreaterThanOrEqual(380);
  expect(await fits(page)).toBe(true);
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  for (const name of ["URL をコピー", "ダウンロード"]) await expect(page.getByRole("button", { name })).toBeVisible();
  const saved = page.waitForEvent("download");
  await page.getByRole("button", { name: "ダウンロード" }).click();
  expect((await saved).suggestedFilename()).toBe(`${TITLE}.html`);
  await page.getByLabel("バージョン", { exact: true }).selectOption(PAST);
  await expect(page).toHaveURL(new RegExp(`doc=${REPORT}&ref=commit%3A${PAST}$`));
});

test("一覧から文書を選んで読め、古い文書は開くまで畳まれている", async ({ page }, info) => {
  await open(page, "repo=shared_documents");
  const list = page.getByRole("navigation", { name: "文書の一覧" });
  await expect(list.getByRole("link", { name: TITLE })).toBeVisible();
  const old = list.getByRole("link", { name: "料金の画面の流れの図" });
  await expect(old).toBeHidden();
  await list.getByText("古い文書").click();
  await expect(old).toBeVisible();
  expect(await fits(page)).toBe(true);
  await list.getByRole("link", { name: TITLE }).click();
  await expect(page.locator("iframe.nd-docs-html")).toBeVisible();
  if (info.project.name === "phone") await expect(list).toBeHidden();
});

test("消された文書の案内と版の選択が、どの幅でも読める", async ({ page }) => {
  await open(page, `doc=${REPORT}`, { "documents.get": { ok: false, status: 409, reason: "shared_document_deleted" } });
  await expect(page.getByRole("heading", { name: "この文書は削除されました" })).toBeVisible();
  await expect(page.getByLabel("バージョン", { exact: true })).toBeVisible();
  expect(await fits(page)).toBe(true);
});
