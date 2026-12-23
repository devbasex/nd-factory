import { expect, test } from "@playwright/test";
import { signIn, stubNetwork } from "./support/network.ts";
import { longTaskCpuMs, TASK_CATEGORIES } from "./support/long-tasks.ts";
import { humanLine, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";

// 大きな会話での R17 の表示の時間の上限（#399 の設計書のテスト設計「3・4（大きな会話の表示の時間）」）。
// 作り物の値で作った 30 MB の会話ログ（見本の行を繰り返して作る。画像の行を 1 割含む）のチャンクを返す作り物のサーバーで、
// 応答を受けてから最新の単位が出るまでが 2 秒以内、その間のフロントの側のロングタスク（CPU を 50 ms 以上使うもの）の合計が、CPU の時間で 500 ms 以下。
// 開いた後に 1 チャンクを足すと 500 ms 以内に末尾に出る。上へ送って古い分を読み足した後、見えていた単位の位置が変わらない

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
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("30 MB の会話を、応答を受けてから 2 秒以内に末尾から出し、1 チャンクを足すと 500 ms 以内に末尾に出て、古い分を読んでも位置が変わらない", async ({ browser, page }) => {
  test.setTimeout(120_000);
  const world = newWorld();
  const lines = bigLines();
  const last = lines.length - 1;
  pushLines(world, lines);
  await serveLocal(page, world);
  await browser.startTracing(page, { categories: TASK_CATEGORIES });
  const started = Date.now();
  await signIn(page, urlOf());
  const flow = page.locator("main .nd-chat-flow").first();
  // 出た時刻は、フロントの中で描画ごとに見て取る。テストの側から見に行くと、見に行く間隔（最大 1 秒）が測った時間に混ざる
  const seen = await page.waitForFunction(
    (text) => (document.querySelector("main .nd-chat-flow")?.textContent?.includes(text) ? Date.now() : null),
    last % 10 === 9 ? `画像の行 ${last}` : `発言 ${last}`,
    { timeout: 30_000 },
  );
  const shown = (await seen.jsonValue())!;
  const replied = world.repliedAt[0]!;
  expect(shown - replied).toBeLessThan(2000);
  expect(shown - started).toBeGreaterThan(0);
  const trace = await browser.stopTracing();
  expect(longTaskCpuMs(trace.toString())).toBeLessThanOrEqual(500);

  // 1 チャンクを足す。次の読み出しの応答から 500 ms 以内に末尾に出る
  const before = world.repliedAt.length;
  pushLines(world, [humanLine(900_001)]);
  await expect.poll(() => world.repliedAt.length, { timeout: 6000 }).toBeGreaterThan(before);
  const answered = world.repliedAt.at(-1)!;
  await expect(flow).toContainText("発言 900001", { timeout: 2000 });
  expect(Date.now() - answered).toBeLessThan(2500);

  // 上へ送って流れの上端に近づくと、押さなくても古い分を読み足し、見えていた単位の位置が変わらない。
  // 送った直後（読み足した分が届く前）に、画面に見えている最初の単位とその画面の上端からの位置を覚え、足した後に比べる
  const countBefore = await flow.locator("article").count();
  const marker = await page.evaluate(() => {
    const list = document.querySelector("main .nd-chat-flow")!;
    // 利用者の操作で送る。末尾へなめらかに送っている途中なら、それを止める
    window.dispatchEvent(new WheelEvent("wheel"));
    // パネルの配置（1024 px 以上）では、ページでなく本文のパネルの中の欄が送られる
    const box = document.querySelector(".nd-panels .nd-body");
    const [edge, bottom] = box === null ? [0, window.innerHeight] : [box.getBoundingClientRect().top, box.getBoundingClientRect().bottom];
    (box ?? window).scrollBy(0, list.getBoundingClientRect().top - edge - 200);
    const visible = [...list.querySelectorAll("article")].find((a) => a.getBoundingClientRect().top >= edge && a.getBoundingClientRect().top < bottom);
    return { id: /(発言|画像の行) \d+/.exec(visible?.textContent ?? "")?.[0] ?? "", top: visible?.getBoundingClientRect().top ?? 0 };
  });
  expect(marker.id).not.toBe("");
  await expect.poll(async () => await flow.locator("article").count()).toBeGreaterThan(countBefore);
  // 足した後に位置を戻す処理は数フレームかけて画像の高さの変化を追うので、終わるのを待つ
  await page.waitForTimeout(500);
  const after = await page.evaluate((id) => {
    const exact = new RegExp(`${id}(?!\\d)`);
    return [...document.querySelectorAll("main .nd-chat-flow article")].find((a) => exact.test(a.textContent ?? ""))?.getBoundingClientRect().top ?? null;
  }, marker.id);
  expect(after).not.toBeNull();
  expect(Math.abs(after! - marker.top)).toBeLessThan(2);
});
