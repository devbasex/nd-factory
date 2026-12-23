import { expect, type Page, test } from "@playwright/test";
import { showDocumentList } from "./support/document-panel.ts";
import { oddChoices } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { listOf, newWorld, serveLocal } from "./support/local-server.ts";
import { paneled } from "./support/panel.ts";

// R22 プロジェクトの文書（docs/nd-factory/detail/documents.md）。図の枠・幅・スクリプトの止まりは、本物のブラウザーでだけ確かめられる

const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const PATH = "docs/design.md";

const MARKDOWN = [
  "# 設計",
  "[見出しへ](#終わりの見出し) と [外](https://example.com/outer)",
  "```mermaid\nflowchart LR\n  A[フロント] --> B[API]\n  B --> C[(保存先)]\n```",
  "```mermaid\nflowchart LR\n  A --> --> ((\n```",
  '```mermaid\nsequenceDiagram\n  A->>B: <img src=x onerror="parent.__xss=1">\n```',
  '<script>window.__xss = 2</script>\n\n<img src="x" onerror="window.__xss = 3">\n\n<iframe srcdoc="<script>parent.__xss=4</script>"></iframe>',
  `| ${Array.from({ length: 14 }, (_, i) => `長い列の名前${i}`).join(" | ")} |\n|${" - |".repeat(14)}\n| ${Array.from({ length: 14 }, () => "とても長い値を入れる").join(" | ")} |`,
  `\`\`\`ts\nconst long = "${"x".repeat(400)}";\n\`\`\``,
  "- [x] 済んだ作業\n- [ ] 残りの作業",
  ...Array.from({ length: 60 }, (_, i) => `段落 ${i}`),
  "## 終わりの見出し",
  "終わり",
].join("\n\n");

async function openDocument(page: Page) {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(
    page,
    newWorld({
      replies: {
        "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]),
        "documents.list": listOf([
          {
            project_id: PROJECT,
            repository: "acme/web",
            branch: "main",
            commit: COMMIT,
            committed_at: "2026-01-02T03:04:05.000Z",
            pull_request: null,
            documents: [{ kind: "document", depth: 0, title: "設計", path: PATH, format: "markdown", size: 100, listed: true, changed: false }],
            outline_errors: [],
            truncated: false,
            untitled: 0,
          },
        ]),
        "documents.get": { ok: true, item: { project_id: PROJECT, repository: "acme/web", commit: COMMIT, path: PATH, format: "markdown", text: MARKDOWN } },
      },
    }),
  );
  await signIn(page, `/p/${PROJECT}/docs?repo=acme/web&path=${PATH}`);
  await expect(page.locator(".nd-docs-body")).toContainText("終わりの見出し");
}

const xss = (page: Page) => page.evaluate(() => (window as unknown as { __xss?: number }).__xss);

test("図を描き、描けない図は理由とソースを出し、ほかの図を止めない", async ({ page }) => {
  await openDocument(page);
  await expect(page.locator('[data-diagram="drawn"]')).toHaveCount(2, { timeout: 30_000 });
  const failed = page.locator('[data-diagram="failed"]');
  await expect(failed).toHaveCount(1);
  await expect(failed.getByRole("note")).toContainText("表示できませんでした");
  await expect(failed.locator("pre")).toContainText("A --> --> ((");
  // 描けた画像が、元の大きさを超えずに出ている
  const [natural, shown] = await page.locator('[data-diagram="drawn"] img').first().evaluate((img: HTMLImageElement) => [img.naturalWidth, img.getBoundingClientRect().width]);
  expect(natural).toBeGreaterThan(50);
  expect(shown).toBeLessThanOrEqual(natural! + 1);
  // 端末の書体によって文字の上下の寸法が違っても、チェックの印は文字の中央にそろう
  for (const font of ["", "sans-serif", "serif", "monospace"]) {
    await page.locator(".nd-docs-body").evaluate((e: HTMLElement, f) => void (e.style.fontFamily = f), font);
    expect(await oddChoices(page), `書体: ${font || "既定"}`).toEqual([]);
  }
  await page.locator(".nd-docs-body").evaluate((e: HTMLElement) => void (e.style.fontFamily = ""));
  // ソースも読める
  await page.locator('[data-diagram="drawn"] summary').first().click();
  await expect(page.locator('[data-diagram="drawn"] pre').first()).toContainText("A[フロント] --> B[API]");
  expect(await xss(page)).toBeUndefined();
});

test("図を描く枠は、フロントと別の origin で、Cookie・ストレージ・API・フロントの DOM に届かない", async ({ page }) => {
  await openDocument(page);
  await expect(page.locator('[data-diagram="drawn"]').first()).toBeVisible({ timeout: 30_000 });
  const element = page.locator("iframe.nd-docs-frame");
  await expect(element).toHaveAttribute("sandbox", "allow-scripts");
  const frame = await (await element.elementHandle())!.contentFrame();
  const reached = await frame!.evaluate(async () => {
    const tries: Record<string, () => unknown> = {
      cookie: () => document.cookie,
      localStorage: () => localStorage.length,
      sessionStorage: () => sessionStorage.length,
      indexedDB: () => new Promise((resolve, reject) => {
        const request = indexedDB.open("nd-device");
        request.onsuccess = resolve;
        request.onerror = reject;
      }),
      parent: () => parent.document.title,
      api: () => fetch("https://api.example.com/v1/projects/list", { method: "POST", body: "[]" }),
    };
    const open: string[] = [];
    for (const [name, attempt] of Object.entries(tries)) {
      try {
        await attempt();
        open.push(name);
      } catch {
        // 届かない
      }
    }
    return open;
  });
  expect(reached).toEqual([]);
});

test("文書の中の HTML のスクリプトは動かず、外のリンクは確認を挟み、見出しへ送れる", async ({ page }) => {
  await openDocument(page);
  const body = page.locator(".nd-docs-body");
  await expect(body.locator("script, iframe")).toHaveCount(0);
  expect(await xss(page)).toBeUndefined();
  await body.getByRole("button", { name: "外" }).click();
  await expect(page.getByRole("dialog")).toContainText("https://example.com/outer");
  await page.keyboard.press("Escape");
  await body.getByRole("link", { name: "見出しへ" }).click();
  await expect(body.getByRole("heading", { name: "終わりの見出し" })).toBeInViewport();
});

test("本文が読める幅で出て、幅の広い表とコードがあっても画面は横にはみ出さない", async ({ page }, info) => {
  await openDocument(page);
  await expect(page.locator('[data-diagram="drawn"]').first()).toBeVisible({ timeout: 30_000 });
  const width = (await page.locator(".nd-docs-body").boundingBox())!.width;
  if (info.project.name === "desktop") expect(width).toBeGreaterThanOrEqual(880);
  if (info.project.name === "phone") expect(width).toBeGreaterThanOrEqual(320);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("スマートフォンでは一覧と本文を 1 つずつ出し、タブレットの幅では並べ、パネルの配置で描く幅ではタブで切り替える", async ({ page }, info) => {
  await openDocument(page);
  const list = page.getByRole("navigation", { name: "文書の一覧" });
  const body = page.locator(".nd-docs-body");
  if (info.project.name !== "phone") {
    await expect(body).toBeVisible();
    await showDocumentList(page);
    await expect(list).toBeVisible();
    await expect(body).toBeVisible({ visible: !paneled(page.viewportSize()!) });
    return;
  }
  await expect(list).toBeHidden();
  await page.getByRole("link", { name: "文書の一覧" }).click();
  await expect(list).toBeVisible();
  await expect(body).toBeHidden();
  await list.locator('[data-section="repository"]').getByRole("link", { name: "設計", exact: true }).click();
  await expect(body).toBeVisible();
  await expect(list).toBeHidden();
});
