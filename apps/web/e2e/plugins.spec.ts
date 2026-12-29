import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, signInSaved, stubNetwork } from "./support/network.ts";
import { NOTES, pluginRow, type Server, serverOf, TOOLS } from "./support/plugins-world.ts";

// 設定の「プラグイン」（docs/nd-factory/plugins.md の「「プラグイン」のページ」と「様子」）の配置と、オフラインの読み出し。
// 切り替え・追加・削除・検索・入口は、単体テストの test/settings-app.test.tsx が見る

const PAGE = "/me?item=plugins";
const area = (page: Page) => page.locator('main [data-part="plugins"]');
const row = (page: Page, name: string) => area(page).locator(`[data-plugin="${name}"]`);
const names = (page: Page) => area(page).locator("[data-plugin]").evaluateAll((all) => all.map((e) => (e as HTMLElement).dataset["plugin"]));
const button = (page: Page, name: string) => area(page).getByRole("button", { name, exact: true });
const sent = (server: Server, name: string) => server.world.calls.filter((call) => call.name === name).map(({ item }) => item);

// 文の長い英語と暗い配色で見る。明るい配色と日本語は、全ページを開く検査（routes・a11y の spec）が見る
test("一覧と追加のページが、PC とスマートフォンの幅で横にはみ出さず、押せる要素が下限の大きさ以上で、文字の対比に当たりが無い", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  const failed = ["not_fetched", "refused", "not_placed"].map((reason, n) => pluginRow(n + 3, { name: reason.replace("_", "-"), unplaced_reasons: [reason] }));
  const server = serverOf({ locale: "en", rows: [NOTES, TOOLS, ...failed] });
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, server.world);
  await signIn(page, PAGE);
  const sound = async (scene: string) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${scene} ${width}`).toBe(true);
      expect(await smallTargets(page), `${scene} ${width}`).toEqual([]);
    }
    expect((await new AxeBuilder({ page }).include('main [data-item="secrets"]').analyze()).violations.map((v) => v.id), scene).toEqual([]);
  };
  // 選んでいる表示は、見た目でも分かる
  const views = page.locator('main [data-part="views"]');
  await expect(views.locator('[aria-pressed="true"]')).toHaveCSS("font-weight", "700");
  await expect(views.locator('[aria-pressed="false"]')).not.toHaveCSS("font-weight", "700");
  await button(page, "More actions for deploy-tools").click();
  await button(page, "View contents").click();
  await row(page, "release-notes").getByRole("switch").click();
  await expect(button(page, "Undo")).toBeVisible();
  await sound("一覧");

  await area(page).locator('[data-part="add-more"]').click();
  const adding = page.locator('main [data-part="plugin-add"]');
  await adding.getByRole("button", { name: "Add", exact: true }).click();
  await adding.getByRole("button", { name: "Add from a GitHub repository" }).click();
  await adding.getByRole("textbox", { name: "GitHub repository" }).fill("acme/kit");
  await adding.getByRole("button", { name: "Read contents", exact: true }).click();
  await adding.getByRole("button", { name: "View contents of tracker" }).click();
  await expect(adding.locator('[data-folder="tracker"] [data-part="unasked"]')).toBeVisible();
  await adding.getByRole("button", { name: "Add weekly-report" }).click();
  await expect(adding.locator('[data-folder="skills/weekly-report"]')).toContainText("Added");
  await sound("追加のページ");
});

test.describe("オフライン", () => {
  test.use({ serviceWorkers: "allow" });

  test("最後に読んだ一覧を出し、有効の切り替えと削除は受け付けない", async ({ page, context }) => {
    const server = serverOf();
    await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
    await serveLocal(page, server.world);
    await signInSaved(page, PAGE);
    await expect(row(page, "release-notes")).toBeVisible();
    await context.setOffline(true);
    await page.reload();
    await expect(area(page).getByRole("status").first()).toContainText("最終読み込みの一覧を表示しています");
    await expect.poll(() => names(page)).toEqual(["release-notes", "deploy-tools"]);
    await expect(area(page).getByRole("switch").first()).toBeDisabled();
    await expect(area(page).locator('input[role="switch"]:enabled')).toHaveCount(0);
    await button(page, "release-notes のほかの操作").click();
    await expect(button(page, "削除する")).toBeDisabled();
    expect([...sent(server, "plugins.update"), ...sent(server, "plugins.delete")]).toEqual([]);
  });
});
