import { expect, type Page, test } from "@playwright/test";
import { listOf, newWorld, serveLocal } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// R22 の共有文書（docs/nd-factory/detail/documents.md の「共有文書」）。幅と、枠の中の止まりだけをここで見る。一覧・版・ダウンロード・消された文書は test/shared-documents-screen.test.tsx が見る

const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const [REPORT, OLD] = ["doc_01935b4e-7c2a-7d10-8f3e-00000000c001", "doc_01935b4e-7c2a-7d10-8f3e-00000000c002"];
const [LATEST, PAST] = ["a".repeat(40), "b".repeat(40)];
const TITLE = "検索の画面の 2 案を、件数と片手での操作のしやすさで見比べた報告";
const HTML = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>${TITLE}</title></head><body><h1>2 案の比較</h1><script>parent.__xss = 1</script><table><tr>${"<th>長い列の名前</th>".repeat(14)}</tr></table><p>${"長い段落。".repeat(40)}</p></body></html>`;

const at = new Date(Date.now() - 60_000).toISOString();
const entry = (id: string, title: string, updated_at: string) => ({ kind: "document", depth: 0, title, path: `${PROJECT}/${id}/index.html`, format: "html", size: 100, listed: true, changed: false, updated_at });

async function open(page: Page, query: string) {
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
      },
    }),
  );
  await signIn(page, `/p/${PROJECT}/docs?${query}`);
}

test("長い題と幅の広い表のある文書を、狭い幅でも広い幅でも横にはみ出さずに読め、スクリプトは動かない", async ({ page }) => {
  await open(page, `doc=${REPORT}`);
  const frame = page.locator("iframe.nd-docs-html");
  await expect(page.frameLocator("iframe.nd-docs-html").getByRole("heading", { name: "2 案の比較" })).toBeVisible();
  for (const [width, least] of [[360, 320], [1280, 400]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.getByRole("button", { name: "ダウンロード" })).toBeVisible();
    // 640 px を跨ぐと枠を描き直すので、描き終わるまで待つ
    await expect(async () => {
      const box = (await frame.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(least);
      expect(box.height).toBeGreaterThanOrEqual(380);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }, `${width} px`).toPass({ timeout: 5_000 });
  }
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
});
