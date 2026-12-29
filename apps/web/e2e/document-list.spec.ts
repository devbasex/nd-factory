import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { docs, talkTo, WEB, worldOf } from "./support/document-list-world.ts";
import { layoutTab } from "./support/panel.ts";
import { type LocalWorld, serveLocal } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// サイドバーの文書の一覧（docs/nd-factory/panel-layout-documents.md、#2166）。640 px 以上で、会話を見たまま一覧を出し、一覧を見たまま文書を選ぶ流れ。
// 会話とプロジェクトの合わせ方・版・URL からの開き方・覚えた配置は test/documents-app.test.tsx が見る

test.skip(({ viewport }) => viewport!.width < 640, "サイドバーを横に並べる幅だけで見る");

const DESIGN = docs(WEB, "repo=acme%2Fweb&path=docs%2Fdesign.md");

const list = (page: Page) => page.getByRole("navigation", { name: "文書の一覧" });
const rows = (page: Page) => list(page).locator('[data-section="repository"] li a');
const row = (page: Page, name: string) => list(page).getByRole("link", { name, exact: true });
const marked = (page: Page) => list(page).locator('a[aria-current="true"]');
const icon = (page: Page, name: string) => page.getByRole("toolbar", { name: "アクティビティバー" }).getByRole("button", { name, exact: true });
const tabs = (page: Page) => page.locator('.nd-panels [data-layout-tab="document"]');
const body = (page: Page) => page.locator(".nd-docs-body");
const flow = (page: Page) => page.locator("main .nd-chat-flow");

async function open(page: Page, world: LocalWorld, path = talkTo(0)): Promise<void> {
  await serveLocal(page, world);
  await signIn(page, path);
}

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("アイコンで会話を見たまま一覧が出て、行を押すと一覧が見えたまま文書が開き、開いている文書の行に印が付く。タブを閉じると印が外れる", async ({ page }) => {
  await open(page, worldOf());
  await expect(flow(page)).toContainText("発言 1");
  const before = page.url();
  const length = await page.evaluate(() => history.length);
  await icon(page, "文書").click();
  await expect(rows(page)).toHaveText(["計画", "設計"]);
  await expect(row(page, "acme-web の報告")).toHaveCount(0);
  await expect(list(page).locator('[data-section="shared"]').getByRole("link")).toContainText("acme-web の報告");
  await expect(flow(page)).toContainText("発言 1");
  await expect(marked(page)).toHaveCount(0);
  // 一覧を開いても、URL も履歴も変えない
  expect(page.url()).toBe(before);
  expect(await page.evaluate(() => history.length)).toBe(length);

  await row(page, "設計").click();
  await expect(body(page)).toContainText("docs/design.md の本文");
  await expect(page).toHaveURL(new RegExp(`${DESIGN.replace("?", "\\?")}$`));
  await expect(rows(page)).toHaveText(["計画", "設計"]);
  await expect(marked(page)).toHaveText("設計");
  // 行を押すと、フォーカスは文書へ移る
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-panel-host="document"]') !== null)).toBe(true);
  await row(page, "計画").click();
  await expect(marked(page)).toHaveText("計画");
  // 色と名前は幅で変わらないので、1 つの幅で見る
  for (const colorScheme of page.viewportSize()!.width < 1024 ? [] : (["light", "dark"] as const)) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const { violations } = await new AxeBuilder({ page }).include(".nd-side").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // 会話のタブへ移っても、最後に見た文書の印は残る。その文書を閉じると外れる
  await layoutTab(page, "chat").click();
  await expect(flow(page)).toContainText("発言 1");
  await expect(marked(page)).toHaveText("計画");
  await tabs(page).filter({ hasText: "計画" }).click();
  await tabs(page).filter({ hasText: "計画" }).locator(".dv-default-tab-action").click();
  await expect(tabs(page).filter({ hasText: "計画" })).toHaveCount(0);
  await expect(list(page).getByRole("link", { name: "計画" })).not.toHaveAttribute("aria-current");
});
