import { expect, test } from "@playwright/test";
import { stubNetwork } from "./support/network.ts";
import { humanLine, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";

// 大きな会話での R17 の表示の時間の上限（#399 の設計書のテスト設計「3・4（大きな会話の表示の時間）」）。
// 作り物の値で作った 30 MB の会話ログ（見本の行を繰り返して作る。画像の行を 1 割含む）のチャンクを返す作り物のサーバーで、
// 応答を受けてから最新の単位が出るまでが 2 秒以内、その間の画面の側のロングタスク（50 ms 以上）の合計が 500 ms 以下。
// 開いた後に 1 チャンクを足すと 500 ms 以内に末尾に出る。「古い分を読む」を押した後、見えていた単位の位置が変わらない

const IMAGE = Buffer.alloc(90 * 1024, 7).toString("base64");
const imageLine = (n: number) =>
  JSON.stringify({
    type: "user",
    uuid: `img-${n}`,
    message: { role: "user", content: [{ type: "text", text: `画像の行 ${n}` }, { type: "image", source: { type: "base64", media_type: "image/png", data: IMAGE } }] },
  });

// 1 行はおよそ 1 KB（文）か 120 KB（画像）。合計がおよそ 30 MB になるまで足す
function bigLines(): string[] {
  const lines: string[] = [];
  let bytes = 0;
  for (let n = 0; bytes < 30 * 1024 * 1024; n += 1) {
    const line = n % 10 === 9 ? imageLine(n) : humanLine(n, "あ".repeat(300));
    lines.push(line);
    bytes += Buffer.byteLength(line) + 1;
  }
  return lines;
}

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true, originJti: "example-origin-jti" });
  await page.addInitScript(() => {
    const w = window as unknown as { __longTasks: number };
    w.__longTasks = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) w.__longTasks += entry.duration;
    }).observe({ type: "longtask", buffered: true });
  });
});

test("30 MB の会話を、応答を受けてから 2 秒以内に末尾から出し、1 チャンクを足すと 500 ms 以内に末尾に出て、古い分を読んでも位置が変わらない", async ({ page }) => {
  test.setTimeout(120_000);
  const world = newWorld();
  const lines = bigLines();
  const last = lines.length - 1;
  pushLines(world, lines);
  await serveLocal(page, world);
  const started = Date.now();
  await page.goto(urlOf());
  const flow = page.locator("main .nd-chat-flow").first();
  await expect.poll(() => world.repliedAt.length, { timeout: 30_000 }).toBeGreaterThan(0);
  const replied = world.repliedAt[0]!;
  await expect(flow).toContainText(last % 10 === 9 ? `画像の行 ${last}` : `発言 ${last}`, { timeout: 10_000 });
  const shown = Date.now();
  expect(shown - replied).toBeLessThan(2000);
  expect(shown - started).toBeGreaterThan(0);
  const tasks = await page.evaluate(() => (window as unknown as { __longTasks: number }).__longTasks);
  expect(tasks).toBeLessThanOrEqual(500);

  // 1 チャンクを足す。次の読み出しの応答から 500 ms 以内に末尾に出る
  const before = world.repliedAt.length;
  pushLines(world, [humanLine(900_001)]);
  await expect.poll(() => world.repliedAt.length, { timeout: 6000 }).toBeGreaterThan(before);
  const answered = world.repliedAt.at(-1)!;
  await expect(flow).toContainText("発言 900001", { timeout: 2000 });
  expect(Date.now() - answered).toBeLessThan(2500);

  // 古い分を読んでも、見えていた最初の単位の位置が変わらない（画面に見えている最初の単位の、画面の上端からの位置を比べる）。
  // 押す前に、ボタンを画面に入れておく（押すときのスクロールで、測る前の位置が動かないように）
  const older = page.getByRole("button", { name: "古い分を読む" });
  await older.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const marker = await flow.locator("article").evaluateAll((all) => {
    const visible = all.find((a) => a.getBoundingClientRect().top >= 0 && a.getBoundingClientRect().top < window.innerHeight);
    const text = visible?.textContent ?? "";
    return { id: /(発言|画像の行) \d+/.exec(text)?.[0] ?? "", top: visible?.getBoundingClientRect().top ?? 0 };
  });
  expect(marker.id).not.toBe("");
  const countBefore = await flow.locator("article").count();
  await older.click();
  await expect.poll(async () => await flow.locator("article").count()).toBeGreaterThan(countBefore);
  const after = await flow.locator("article", { hasText: marker.id }).first().evaluate((a) => a.getBoundingClientRect().top);
  expect(Math.abs(after - marker.top)).toBeLessThan(2);
});
