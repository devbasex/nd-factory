import { expect, type Page, test } from "@playwright/test";
import { signIn, stubNetwork } from "./support/network.ts";
import { listOf, type LocalWorld, machineRow, newWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";

// 所有PC のストレージの通知の帯と、所有PC（R19）のストレージの欄（#1763・docs/nd-factory/disk-space.md の「フロント」）。
// いちばん長い文とボタンを出す停止の帯が、スマートフォンと PC の幅で横にはみ出さず、押せる大きさを保つことを見る。文と確認の操作は test/storage-banner.test.tsx が見る

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const USER = {
  user_id: "usr_01935b4e-7c2a-7d10-8f3e-00000000b001",
  display_name: "acme",
  locale: "ja",
  conversation_language: "ja",
  color_theme: "standard",
  time_zone: "Asia/Tokyo",
  created_at: "2026-01-02T03:04:05.000Z",
  logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: "2026-01-02T03:04:05.000Z", delete_pending: false }],
  version: 1,
};

const storage = (stage: string, over: Record<string, unknown> = {}) => ({
  stage,
  reasons: ["free"],
  kind: "docker_desktop_mac",
  free_bytes: 4_500_000_000,
  total_bytes: 500_000_000_000,
  forecast_seconds: null,
  top: [{ name: "docker:Images", bytes: 120_000_000_000 }, { name: "outside", bytes: 80_000_000_000 }],
  measured_at: new Date().toISOString(),
  ...over,
});

const alert = (level: string) => ({ level, acknowledged_at: null });

const worldOf = (machine: Record<string, unknown>): LocalWorld =>
  newWorld({
    machine: machineRow({ name: "acme-pc", ...machine }),
    replies: {
      "projects.list": listOf([]),
      "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner", version: 1 }]),
      "users.get": { ok: true, item: USER },
      "notification_targets.list": listOf([]),
      "machine_downloads.list": listOf([]),
    },
  });

const banner = (page: Page) => page.locator('[data-part="storage-banner"]');
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("停止の帯と所有PC のストレージの欄が、狭い幅でも広い幅でも横にはみ出さず、押せる大きさを保つ", async ({ page }) => {
  await serveLocal(page, worldOf({ storage: storage("stop", { free_bytes: 1_200_000_000 }), storage_alert: alert("stop") }));
  await signIn(page, "/me/machines?item=environment");
  await expect(banner(page).locator('[data-part="storage-no-targets"]')).toBeVisible();
  await expect(page.locator('[data-part="machine-storage"]')).toBeVisible();
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(banner(page).getByRole("button", { name: "確認した" })).toBeVisible();
    // 640 px を跨ぐと枠を描き直すので、描き終わるまで待つ
    await expect(async () => {
      expect(await fits(page)).toBe(true);
      expect(await smallTargets(page)).toEqual([]);
    }, `${width} px`).toPass({ timeout: 5_000 });
  }
});
