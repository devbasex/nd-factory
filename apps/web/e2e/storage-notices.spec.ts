import { expect, type Page, test } from "@playwright/test";
import { signIn, stubNetwork } from "./support/network.ts";
import { listOf, type LocalWorld, machineRow, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";

// 所有PC のストレージの通知の帯と、所有PC（R19）のストレージの欄（#1763・docs/nd-factory/disk-space.md の「フロント」）。
// 3 つの幅（スマートフォン・タブレット・PC）で、PC の名前・空き・理由・利用者にできることが出て、横にはみ出さないことを確かめる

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

const TARGET = {
  destination_id: "dst_01935b4e-7c2a-7d10-8f3e-00000000f201",
  kind: "web_push",
  last4: "ab01",
  fingerprint: "1".repeat(64),
  state: "active",
  show_details: false,
  digest: false,
  digest_hours: [9, 13, 17],
  created_at: "2026-01-01T00:00:00.000Z",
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

function worldOf(machine: Record<string, unknown>, targets: unknown[] = []): LocalWorld {
  const world = newWorld({
    machine: machineRow({ name: "acme-pc", ...machine }),
    session: sessionRow(),
    replies: {
      "projects.list": listOf([]),
      "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner", version: 1 }]),
      "users.get": { ok: true, item: USER },
      "notification_targets.list": listOf(targets),
      "machine_downloads.list": listOf([]),
    },
  });
  // 確認すると、サーバーと同じく確認の時刻を残す
  world.replies["machine_storage_alerts.acknowledge"] = (item: Record<string, unknown>) => {
    const at = new Date().toISOString();
    const current = world.machine["storage_alert"] as Record<string, unknown>;
    world.machine["storage_alert"] = { ...current, acknowledged_at: at };
    return { ok: true, item: { machine_id: item["machine_id"], acknowledged_at: at } };
  };
  return world;
}

const banner = (page: Page) => page.locator('[data-part="storage-banner"]');
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("注意の帯は PC の名前・空き・理由・できることを出し、確認すると帯から外れる。通知先が無ければ追加を勧める", async ({ page }) => {
  const world = worldOf({ storage: storage("attention", { reasons: ["free", "forecast"], forecast_seconds: 5 * 3600 }), storage_alert: alert("attention") });
  await serveLocal(page, world);
  await signIn(page, "/");
  const line = banner(page).locator('[data-line="level"]');
  await expect(line).toContainText("acme-pc の空きが少なくなっています");
  await expect(line).toContainText("空き 4.5 GB");
  await expect(line).toContainText("理由: 空きが少ない・このままだと空きがなくなる見込み");
  await expect(line).toContainText("約 5 時間以内に新しい作業が止まる見込みです");
  await expect(line).toContainText("使わない Docker のイメージとコンテナを片付けてください");
  await expect(banner(page).locator('[data-part="storage-no-targets"]')).toContainText("通知先を追加");
  await expect(line.getByRole("button", { name: "閉じる" })).toBeVisible();
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await line.getByRole("button", { name: "確認した" }).click();
  await expect(banner(page)).toHaveCount(0);
  expect(world.calls.filter((c) => c.name === "machine_storage_alerts.acknowledge").map((c) => c.item)).toEqual([{ machine_id: world.machine["machine_id"] }]);
});

test("停止の帯は閉じられず、確認した後も出し続ける。通知先があれば追加を勧めない", async ({ page }) => {
  const world = worldOf({ storage: storage("stop", { free_bytes: 1_200_000_000 }), storage_alert: alert("stop") }, [TARGET]);
  await serveLocal(page, world);
  await signIn(page, "/");
  const line = banner(page).locator('[data-line="level"]');
  await expect(line).toContainText("acme-pc の空きがほとんどないため、新しいセッションと再開を止めました");
  await expect(line).toContainText("空き 1.2 GB");
  await expect(line).toContainText("理由: 空きが少ない");
  await expect(line).toContainText("使わない Docker のイメージとコンテナを片付けてください");
  await expect(line.getByRole("button", { name: "閉じる" })).toHaveCount(0);
  await expect(banner(page).locator('[data-part="storage-no-targets"]')).toHaveCount(0);
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await line.getByRole("button", { name: "確認した" }).click();
  await expect(line).toContainText("確認済み");
  await expect(line.getByRole("button", { name: "確認した" })).toHaveCount(0);
  // 内訳を見ると、所有PC の動作環境にストレージの欄が出る
  await line.getByRole("link", { name: "内訳を見る" }).click();
  const part = page.locator('[data-part="machine-storage"]');
  await expect(part).toContainText("段階: 停止");
  await expect(part).toContainText("空き 1.2 GB / 全体 500 GB");
  await expect(part).toContainText("Docker のイメージ: 120 GB");
  await expect(part).toContainText("nd-factory の外: 80 GB");
  await expect(part.locator('[data-part="machine-storage-notice"]')).toContainText("使わない Docker のイメージとコンテナを片付けてください");
  expect(await fits(page)).toBe(true);
});

test("連絡が途絶えた PC は、最後の空きと、確かめることを出す", async ({ page }) => {
  const since = new Date(Date.now() - 20 * 60_000).toISOString();
  const world = worldOf({ state: "offline", storage: storage("attention"), storage_alert: alert("attention"), storage_silence: { since, ended_at: null, cause: "unknown", acknowledged_at: null } });
  await serveLocal(page, world);
  await signIn(page, "/");
  const line = banner(page).locator('[data-line="silent"]');
  await expect(line).toContainText("acme-pc と連絡が取れません。最後の空きは 4.5 GB でした。");
  await expect(line).toContainText("PC の電源と通信と、ディスクの空きを確認してください");
  expect(await fits(page)).toBe(true);
});
