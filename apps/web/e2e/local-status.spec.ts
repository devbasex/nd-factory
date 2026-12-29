import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { paneled } from "./support/panel.ts";

// セッションの status の置き場（#399 の受け入れ条件 12・#772）。入力欄のすぐ下の 1 行の配置だけを見る。
// statusLine のコマンドが送る値は apps/nd-runtime/test/statusline.test.ts、値の出し方と置き換わりは apps/web/test/session-status.test.ts・local-session.test.tsx が見る

const bar = (page: Page) => page.getByRole("group", { name: "セッションの状態" });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("会話の状態は、入力欄のすぐ下の 1 行に収まり、詳しく開いても横にはみ出さない（#772）", async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const updated_at = new Date().toISOString();
  const world = newWorld({ replies: { "projects.list": listOf([]), "teams.list": listOf([]) } });
  world.session = sessionRow({
    status: { schema: 1, updated_at, model: { id: "claude-opus-5-5", display_name: "Opus 5.5" }, effort: "high", context: { used_tokens: 440_000, window_size: 1_000_000, decide_from: 400_000, limit: 450_000 }, rate_limits: { five_hour_used_percentage: 96, seven_day_used_percentage: 12 }, account_label: "acme-dev" },
    status_received_at: updated_at,
  });
  pushLines(world, [humanLine(1)]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  // 警告の利用上限は閉じていても出るので、閉じた行がいちばん長い
  await expect(bar(page)).toContainText("5 時間 96%（警告）");
  const details = bar(page).getByRole("button", { name: "詳しく" });
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    // パネルの配置で描く幅との間を移ると、会話を作り直し、その間は入力欄が文書から外れる。新しい配置に替わり、入力欄が戻ってから測る
    await expect(page.locator(".nd-panels")).toHaveCount(paneled({ width }) ? 1 : 0);
    await expect(async () => {
      const [box, line, button] = [await page.locator(".nd-composer-box").boundingBox(), await bar(page).boundingBox(), await details.boundingBox()];
      if (box === null || line === null || button === null) throw new Error(`幅 ${width}px: 入力欄か状態の行がまだ出ていない`);
      const gap = line.y - (box.y + box.height);
      expect(gap, `幅 ${width}px`).toBeGreaterThanOrEqual(0);
      expect(gap, `幅 ${width}px`).toBeLessThan(12);
      if (width === 1280) expect(line.height).toBeLessThanOrEqual(button.height + 1);
    }).toPass({ timeout: 5_000 });
    await details.click();
    await expect(bar(page)).toContainText("7 日 12%");
    expect(await fits(page), `幅 ${width}px`).toBe(true);
    await details.click();
  }
});
