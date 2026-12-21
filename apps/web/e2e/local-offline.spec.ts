import { expect, test } from "@playwright/test";
import { snapshotKinds } from "./support/device-db.ts";
import { humanLine, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";
import { goOffline, signInSaved, stubNetwork } from "./support/network.ts";

// つながっていない端末で手元の会話（R17）を開き直す（docs/nd-factory/detail/local-conversation.md の「ページの置き方」）

test.use({ serviceWorkers: "allow" });

test("つながらないまま手元の会話を開き直すと、端末のキャッシュにある分と「これより前は、つながると読めます」が出る", async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld();
  // 開くと末尾の 20 チャンクを読み、画面の数スクロール分に足りなければ上へ読み足す。どこまで読むかは画面の高さで変わるので、
  // つながっていたときに出ていた最初の発言を測る。途中から読んだ先頭の行は、前の行の続きかもしれないので出ない
  pushLines(world, Array.from({ length: 60 }, (_, i) => humanLine(i + 1, "。")));
  await serveLocal(page, world);
  await signInSaved(page, urlOf());
  const flow = page.locator("main .nd-chat-flow").first();
  await expect(flow).toContainText("発言 60。");
  // 読み足し終える（出ている発言の数が変わらなくなる）のを待つ
  const settled = async () => {
    const count = await flow.locator("article").count();
    await page.waitForTimeout(500);
    return count === (await flow.locator("article").count());
  };
  await expect.poll(settled).toBe(true);
  const online = await flow.locator("article").count();
  const first = Number(/発言 (\d+)。/.exec((await flow.locator("article").first().textContent()) ?? "")?.[1]);
  expect(first).toBeGreaterThan(1);
  await expect.poll(() => snapshotKinds(page)).toEqual(expect.arrayContaining(["local-sessions", "local-messages"]));

  await goOffline(page);
  const before = world.calls.length;
  await page.goto(urlOf());
  await expect(flow).toContainText("発言 60。");
  await expect(flow).toContainText(`発言 ${first}。`);
  await expect(flow).not.toContainText(`発言 ${first - 1}。`);
  // つながっていたときに出ていた分が、そのまま出る
  await expect(flow.locator("article")).toHaveCount(online);
  const note = page.getByText("これより前は、オンラインになると表示できます");
  await expect(note).toBeVisible();
  // 注記は、出ている分より前に置く
  expect(await note.evaluate((el) => (el.compareDocumentPosition(document.querySelector("main .nd-chat-flow")!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)).toBe(true);
  expect(world.calls).toHaveLength(before);
});
