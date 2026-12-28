import { expect, test } from "@playwright/test";
import { longTaskCpuMs, TASK_CATEGORIES } from "./support/long-tasks.ts";
import { humanLine, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 数百の単位の会話を上下にスクロールしても、位置が跳ねず、届くたびの描き直しでフレームを落とさない（#1144）。
// 600 の単位を読み、描画のフレームごとに 60 px ずつ上端まで戻ってから末尾まで送る。その間の layout-shift の合計と、中身の高さが変わった量を測る。
// 次の読み出し（2 秒ごと）を 10 秒待つ間の、フロントの側のロングタスクの CPU の時間も測る。変わらない単位を描き直すと、読み出しのたびに伸びる。
// 直す前の値（phone）: layout-shift 0.0069・中身の高さの変化 31,853 px・待つ間のロングタスク 2,451 ms

const assistantLine = (n: number): string => {
  const content = [
    { type: "text", text: `応答 ${n} の段落です。${"読みやすい幅で折り返す長い文です。".repeat(3 + (n % 7) * 4)}\n\n\`\`\`ts\nconst answer = ${n};\n\`\`\`\n\n続き。${"もう少し長い文です。".repeat((n % 5) * 6)}` },
    { type: "tool_use", id: `toolu_${n}`, name: "Bash", input: { command: `echo ${n}` } },
  ];
  return JSON.stringify({ type: "assistant", uuid: `a-${n}`, timestamp: "2026-01-02T00:00:01.000Z", message: { id: `msg-${n}`, role: "assistant", model: "example-model", content } });
};

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("600 の単位の会話を上下にスクロールしても位置が跳ねず、読み出しのたびに描き直さない", async ({ browser, page }) => {
  test.setTimeout(240_000);
  const world = newWorld({ session: sessionRow({ state: { kind: "working", at: new Date().toISOString() } }) });
  const turns = 200;
  pushLines(world, Array.from({ length: turns }, (_, i) => [humanLine(i), assistantLine(i)]).flat());
  await serveLocal(page, world);
  await signIn(page, urlOf());
  const flow = page.locator("main .nd-chat-flow").first();
  await expect(flow).toContainText(`応答 ${turns - 1} の段落です`);
  const older = page.getByRole("button", { name: "以前のメッセージを読み込む" });
  // 上端の近くではフロントが古い分を先に読む。数えてから押すまでの間に先読みが最後の分を読み終えるとボタンが消え、押す操作が時間切れまで待つ。
  // 押せないときは、ボタンが消えた（全部を読んだ）ことを確かめて抜ける
  while ((await older.count()) > 0) {
    const count = await flow.locator(":scope > li").count();
    const pressed = await older.click({ timeout: 5_000 }).then(
      () => true,
      () => false,
    );
    if (!pressed) {
      await expect(older).toHaveCount(0);
      break;
    }
    // 先読みと押した分の読み出しが重なると、押した分が最後の分の後を読んで何も足さないことがある。そのときはボタンが消える
    await expect.poll(async () => (await older.count()) === 0 || (await flow.locator(":scope > li").count()) > count).toBe(true);
  }
  expect(await flow.locator(":scope > li").count()).toBeGreaterThanOrEqual(600);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(1000);

  await browser.startTracing(page, { categories: TASK_CATEGORIES });
  // page.waitForTimeout で待たない。Playwright の記録（trace）が操作の前後に DOM の写しを取り、そのページの側のタスクが測った時間に混ざる
  await new Promise((resolve) => setTimeout(resolve, 10_000));
  const idleLongMs = longTaskCpuMs((await browser.stopTracing()).toString());

  const moved = await page.evaluate(async () => {
    let shift = 0;
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) if (!entry.hadRecentInput) shift += entry.value;
    });
    observer.observe({ type: "layout-shift" });
    let heightChange = 0;
    const run = async (step: number, frames: number) => {
      for (let i = 0; i < frames; i += 1) {
        const height = document.documentElement.scrollHeight;
        window.scrollBy(0, step);
        await new Promise((resolve) => requestAnimationFrame(resolve));
        heightChange += Math.abs(document.documentElement.scrollHeight - height);
      }
    };
    await run(-60, 1200);
    await run(60, 1200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    observer.disconnect();
    return { shift, heightChange };
  });
  expect(moved).toEqual({ shift: 0, heightChange: 0 });
  // 直す前は 2,000 ms を超えた。読み出しのほかの処理の分を残す
  expect(idleLongMs).toBeLessThanOrEqual(500);
});
