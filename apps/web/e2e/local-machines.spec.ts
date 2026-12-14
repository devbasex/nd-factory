import { expect, type Page, test } from "@playwright/test";
import { signIn, stubNetwork } from "./support/network.ts";
import { humanLine, listOf, type LocalWorld, machineRow, newWorld, pushBytes, pushGap, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";

// R17 手元の会話（#399 の受け入れ条件 3・4）。画面を本番の mode で開き、手元の会話の 3 つの操作を作り物のサーバーで返す。
// 開いている間に足したチャンクが再読み込みなしで末尾に出る・50 チャンクを超える分が続けて出る・複数のチャンクに分かれた 1 行が 1 行で出る・
// 欠落範囲のマーカー・ハートビートが途絶えたマシンの添え書き・登録を解除した後の「見つかりません」

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const flow = (page: Page) => page.locator("main .nd-chat-flow").first();

test("開いている間に足したチャンクが、再読み込みなしで末尾に出る", async ({ page }) => {
  const world = newWorld();
  pushLines(world, [humanLine(1), humanLine(2)]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText("発言 2");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("手元の会話");
  const navigations = await page.evaluate(() => performance.getEntriesByType("navigation").length);
  pushLines(world, [humanLine(3)]);
  await expect(flow(page)).toContainText("発言 3", { timeout: 5000 });
  expect(await page.evaluate(() => performance.getEntriesByType("navigation").length)).toBe(navigations);
  expect(world.calls.some((c) => c.name === "local_messages.list" && c.item["direction"] === "older")).toBe(true);
});

test("50 チャンクを超える分が、続けて出る", async ({ page }) => {
  const world = newWorld();
  pushLines(world, [humanLine(0)]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText("発言 0");
  pushLines(world, Array.from({ length: 130 }, (_, i) => humanLine(i + 1)));
  await expect(flow(page)).toContainText("発言 130", { timeout: 6000 });
});

test("複数のチャンクに分かれた 1 行は、1 行で出る", async ({ page }) => {
  const world = newWorld();
  const bytes = new TextEncoder().encode(`${humanLine(7)}\n`);
  pushBytes(world, bytes.slice(0, 25));
  pushBytes(world, bytes.slice(25, 70));
  pushBytes(world, bytes.slice(70));
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText("発言 7");
  await expect(flow(page).locator("article")).toHaveCount(1);
});

test("欠落範囲のマーカーが、理由ごとの文で出る", async ({ page }) => {
  const world = newWorld();
  pushLines(world, [humanLine(1)]);
  pushGap(world, "missing");
  pushLines(world, [humanLine(2)]);
  pushGap(world, "paused");
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText("この間の会話は手元に残っていません");
  await expect(flow(page)).toContainText("この間は送るのを止めていました");
});

test("ハートビートが途絶えたマシンで、「つながっていません」の添え書きが出る", async ({ page }) => {
  const world = newWorld({ machine: machineRow({ state: "offline", last_heartbeat_at: "2026-01-01T12:00:00.000Z" }) });
  pushLines(world, [humanLine(1)]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(page.getByText("マシンとつながっていません")).toBeVisible();
  await expect(page.getByText("止まったとは限りません")).toBeVisible();
  await expect(flow(page)).toContainText("発言 1");
});

test("登録を解除した後は「見つかりません」を出す", async ({ page }) => {
  const world = newWorld({ session: null });
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(page.locator('[data-state="notFound"]')).toContainText("見つか");
});

test("どの幅でも横にはみ出さず、押せる要素は 44 px 以上", async ({ page }) => {
  const world = newWorld();
  pushLines(world, [humanLine(1, "x".repeat(400))]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText("発言 1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

// R2 の「手元のマシン」と R14（#399 の受け入れ条件 1・5・10・11・13）。オーガナイザーもプロジェクトも無い利用者の画面に出す

const USER = {
  user_id: "usr_01935b4e-7c2a-7d10-8f3e-00000000b001",
  display_name: "acme",
  locale: "ja",
  time_zone: "Asia/Tokyo",
  created_at: "2026-01-02T03:04:05.000Z",
  logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: "2026-01-02T03:04:05.000Z", delete_pending: false }],
  version: 1,
};

// ホストと 2 つのコンテナ。同じ名前のラッパーが別の置き場にあり、ホストには 2 つのオーガナイザーがある
function threePlaces(machine: Record<string, unknown> = {}): LocalWorld {
  return newWorld({
    machine: machineRow({ paused: true, quota_state: "storage_full", runtime_outdated: true, min_runtime_version: "0.2.0", ...machine }),
    others: [
      sessionRow({ session_id: "organizer-2", name: `acme-second-${"x".repeat(80)}` }),
      sessionRow({ session_id: "organizer-3", container_id: "dev-1-a1b2c3", place: { kind: "container", name: "dev-1" }, place_state: "running" }),
      sessionRow({ session_id: "lane-7", container_id: "dev-1-a1b2c3", place: { kind: "container", name: "dev-1" }, place_state: "running", name: "acme-lane-7", role: "conductor" }),
      sessionRow({ session_id: "organizer-4", container_id: "dev-2-d4e5f6", place: { kind: "container", name: "dev-2" }, place_state: "stopped", name: "acme-old" }),
    ],
    replies: {
      "organizers.list": listOf([]),
      "projects.list": listOf([]),
      // 席を持つチームが 0 件だと、R2 がチームの作成ダイアログを開いて行を押せない
      "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner", version: 1 }]),
      "users.get": { ok: true, item: USER },
      "notification_targets.list": listOf([]),
      "delegations.list": listOf([]),
      "machine_downloads.list": listOf([{ url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" }]),
    },
  });
}

const NOTICES = [/一時停止中です/, /送る量の上限に達しています/, /nd ランタイムを更新してください（0\.2\.0 以上が要ります）/];
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("R2 のマシンに ndf run で流している Issue を出し、切れ目の無い長い理由でも横にはみ出さない", async ({ page }) => {
  const world = threePlaces();
  const run = { machine_id: world.machine["machine_id"], repo: "acme-app", pr: null, usd: 0.5, updated_at: "2026-01-02T23:58:00.000Z" };
  world.replies["local_runs.list"] = listOf([
    { ...run, issue: 101, step: "build", state: "running", reason: null },
    { ...run, issue: 102, step: "check", state: "stopped", reason: "x".repeat(2000) },
  ]);
  await serveLocal(page, world);
  await signIn(page, "/");
  await expect(page.locator('[data-run="101"]')).toContainText("工程: build");
  await expect(page.locator('[data-run="102"]')).toContainText("止まった工程: check");
  expect(await fits(page)).toBe(true);
});

test("R2 の手元のマシンは、ホストと 2 つのコンテナの 3 段に行を出し、横にはみ出さない", async ({ page }) => {
  await serveLocal(page, threePlaces());
  await signIn(page, "/");
  const section = page.locator('[data-part="local-machines"]');
  await expect(section.locator("[data-placement] h4")).toHaveText(["ホスト", "dev-1", "dev-2"]);
  await expect(section.locator("[data-local-session]")).toHaveCount(5);
  // 同じ名前のラッパーは、置き場ごとに別の行で出る
  await expect(section.getByRole("link", { name: "acme-organizer", exact: true })).toHaveCount(2);
  await expect(section.locator("[data-placement]").nth(2)).toContainText("止まっている");
  for (const notice of NOTICES) await expect(section.getByText(notice)).toBeVisible();
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await section.getByRole("link", { name: "acme-lane-7", exact: true }).click();
  await expect(page).toHaveURL(/\/c\/dev-1-a1b2c3\/sessions\/lane-7$/);
});

test("収集コンテナが動いていなければ、R2 にホストの会話は届いていると出す", async ({ page }) => {
  await serveLocal(page, threePlaces({ collector_state: "not_running" }));
  await signIn(page, "/");
  await expect(page.getByText("収集コンテナが動いていません）。ホストの会話は届いています")).toBeVisible();
});

test("R14 はマシンと集めている置き場を出し、版の食い違いから更新の手順を開き、横にはみ出さない", async ({ page }) => {
  await serveLocal(page, threePlaces({ key_storage: "file" }));
  await signIn(page, "/me");
  const section = page.locator('[data-part="local-machines"]');
  await expect(section.locator("[data-machine]")).toHaveCount(1);
  await expect(section.locator("[data-place]")).toHaveCount(3);
  await expect(section).toContainText("キーの保存先: ファイル");
  for (const notice of NOTICES) await expect(section.getByText(notice)).toBeVisible();
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await section.getByRole("button", { name: "更新の手順", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("node nd-runtime.mjs install");
  expect(await fits(page)).toBe(true);
});

test("終わった会話は R2 の既定の表示に出ず、件数を開くと今までどおり読める", async ({ page }) => {
  const at = new Date().toISOString();
  const world = threePlaces();
  world.session = sessionRow({ state: { kind: "ended", at } });
  world.others.push(sessionRow({ session_id: "working-1", name: "acme-working", state: { kind: "working", at } }));
  pushLines(world, [humanLine(1)]);
  await serveLocal(page, world);
  await signIn(page, "/");
  const host = page.locator('[data-placement="host"]');
  await expect(host.locator("[data-local-session]").first()).toContainText("作業中");
  const ended = host.locator('[data-local-session="organizer-1"]');
  await expect(ended).toBeHidden();
  expect(await smallTargets(page)).toEqual([]);
  await host.getByText("終わった会話 1 件").click();
  await expect(ended).toBeVisible();
  // 読み直しても、開いたままになる
  const lists = () => world.calls.filter((c) => c.name === "local_sessions.list").length;
  const before = lists();
  await expect.poll(lists, { timeout: 8000 }).toBeGreaterThan(before + 1);
  await expect(ended).toBeVisible();
  expect(await fits(page)).toBe(true);
  await ended.getByRole("link").click();
  await expect(page).toHaveURL(/\/c\/host\/sessions\/organizer-1$/);
  await expect(flow(page)).toContainText("発言 1");
});
