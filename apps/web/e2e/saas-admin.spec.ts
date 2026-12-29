import { expect, type Page, test } from "@playwright/test";
import { newWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, stubNetwork, USER_ID } from "./support/network.ts";
import { ALICE, BOB, saasReplies, serverOf } from "./support/saas-admin-world.ts";

// 設定の「SaaS 管理」（R26。#1752。docs/nd-factory/feature-toggles.md の「SaaS 管理ページ」）の、値の入った行の配置。
// 切り替え・追加・削除・記録の文言は test/saas-admin-app.test.tsx が見る

// 押せる要素が下限の大きさ以上で、横にはみ出さない（PC とスマートフォンの幅で同じ操作ができる。Value 3）
async function expectFits(page: Page, item: string): Promise<void> {
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await smallTargets(page), `${item} ${width}`).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${item} ${width}`).toBe(true);
  }
}

test("文の長い英語で、どの項目も値の入った行が PC とスマートフォンの幅に収まり、押せる要素は下限の大きさ以上", async ({ page }) => {
  const server = serverOf([USER_ID, BOB]);
  const setting = { key: "features.digest", scope: "user", value: "false", path: null, merged: [], unused: [{ scope: "repo", value: "true", path: null, reason: "larger" }] };
  server.flags[0]!.users.push({ user_id: ALICE, display_name: "Alice", on: false, version: 1 });
  server.flags.push({ name: "features.digest", kind: "ndf", remove_by: null, global: null, users: [], ndf: { description: "Write a digest of the changes", description_en: null, editable: true, readings: [{ machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000d001", machine_name: "acme-note", setting }] } });
  // 件数にまとめ、開発者モードの印も付いた、文の最も長い記録
  server.records.push({ record_id: "aud_01935b4e-7c2a-7d10-8f3e-00000000c006", occurred_at: CREATED_AT, actor: { kind: "mission", user_id: USER_ID, display_name: "acme", session_short_id: 12 }, operation: "saas_owners.add", changes: [{ kind: "owner", user_id: ALICE, display_name: "Alice", action: "add" }], developer_mode: "connected", count: 1_234_567 });
  server.usage = { counted_days: ["2026-01-15", "2026-01-14"], judged_days: 14, low_below: 10, features: [{ kind: "flag", name: "local_browser", status: "low", uses: 2, days: [{ day: "2026-01-14", uses: 2, people: 1 }] }] };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, newWorld({ replies: saasReplies(server, "development", "en") }));
  await signIn(page, "/admin");

  const row = page.locator('[data-flag="notice.web_push"]');
  await row.getByRole("button", { name: "Per-user settings" }).click();
  await expect(row.locator(`[data-user="${ALICE}"]`)).toBeVisible();
  await expectFits(page, "flags");
  for (const [item, shown] of [["owners", `[data-owner="${BOB}"]`], ["developer", "[data-project]"], ["usage", '[data-feature="local_browser"]'], ["history", '[data-part="record-count"]']] as const) {
    await page.locator(`.nd-saas-items [data-item="${item}"]`).click();
    await expect(page.locator(`main ${shown}`).first()).toBeVisible();
    if (item === "usage") await page.locator('[data-feature="local_browser"] > summary, [data-feature="local_browser"] summary').first().click();
    await expectFits(page, item);
  }
});
