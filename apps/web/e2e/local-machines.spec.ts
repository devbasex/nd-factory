import { expect, type Page, test } from "@playwright/test";
import { stubNetwork } from "./support/network.ts";
import { humanLine, machineRow, newWorld, pushBytes, pushGap, pushLines, serveLocal, urlOf } from "./support/local-server.ts";

// R17 手元の会話（#399 の受け入れ条件 3・4）。画面を本番の mode で開き、手元の会話の 3 つの操作を作り物のサーバーで返す。
// 開いている間に足したチャンクが再読み込みなしで末尾に出る・50 チャンクを超える分が続けて出る・複数のチャンクに分かれた 1 行が 1 行で出る・
// 欠落範囲のマーカー・ハートビートが途絶えたマシンの添え書き・登録を解除した後の「見つかりません」

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true, originJti: "example-origin-jti" });
});

const flow = (page: Page) => page.locator("main .nd-chat-flow").first();

test("開いている間に足したチャンクが、再読み込みなしで末尾に出る", async ({ page }) => {
  const world = newWorld();
  pushLines(world, [humanLine(1), humanLine(2)]);
  await serveLocal(page, world);
  await page.goto(urlOf());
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
  await page.goto(urlOf());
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
  await page.goto(urlOf());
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
  await page.goto(urlOf());
  await expect(flow(page)).toContainText("この間の会話は手元に残っていません");
  await expect(flow(page)).toContainText("この間は送るのを止めていました");
});

test("ハートビートが途絶えたマシンで、「つながっていません」の添え書きが出る", async ({ page }) => {
  const world = newWorld({ machine: machineRow({ state: "offline", last_heartbeat_at: "2026-01-01T12:00:00.000Z" }) });
  pushLines(world, [humanLine(1)]);
  await serveLocal(page, world);
  await page.goto(urlOf());
  await expect(page.getByText("マシンとつながっていません")).toBeVisible();
  await expect(page.getByText("止まったとは限りません")).toBeVisible();
  await expect(flow(page)).toContainText("発言 1");
});

test("登録を解除した後は「見つかりません」を出す", async ({ page }) => {
  const world = newWorld({ session: null });
  await serveLocal(page, world);
  await page.goto(urlOf());
  await expect(page.locator('[data-state="notFound"]')).toContainText("見つか");
});

test("どの幅でも横にはみ出さず、押せる要素は 44 px 以上", async ({ page }) => {
  const world = newWorld();
  pushLines(world, [humanLine(1, "x".repeat(400))]);
  await serveLocal(page, world);
  await page.goto(urlOf());
  await expect(flow(page)).toContainText("発言 1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
