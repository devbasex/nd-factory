import { expect, test } from "@playwright/test";
import { snapshotKinds } from "./support/device-db.ts";
import { humanLine, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";
import { goOffline, signInSaved, stubNetwork } from "./support/network.ts";

// つながっていない端末で手元の会話（R17）を開き直す（docs/nd-factory/detail/local-conversation.md の「画面の置き方」）

test.use({ serviceWorkers: "allow" });

test("つながらないまま手元の会話を開き直すと、端末のキャッシュにある分と「これより前は、つながると読めます」が出る", async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld();
  // 1 ページは 50 チャンクなので、キャッシュに置くのは発言 11 から。途中から読んだ先頭の行は、前の行の続きかもしれないので出ない
  pushLines(world, Array.from({ length: 60 }, (_, i) => humanLine(i + 1, "。")));
  await serveLocal(page, world);
  await signInSaved(page, urlOf());
  const flow = page.locator("main .nd-chat-flow").first();
  await expect(flow).toContainText("発言 60。");
  const online = await flow.locator("article").count();
  await expect.poll(() => snapshotKinds(page)).toEqual(expect.arrayContaining(["local-sessions", "local-messages"]));

  await goOffline(page);
  const before = world.calls.length;
  await page.goto(urlOf());
  await expect(flow).toContainText("発言 60。");
  await expect(flow).toContainText("発言 12。");
  await expect(flow).not.toContainText("発言 10。");
  // つながっていたときに出ていた分が、そのまま出る
  await expect(flow.locator("article")).toHaveCount(online);
  const note = page.getByText("これより前は、オンラインになると表示できます");
  await expect(note).toBeVisible();
  // 注記は、出ている分より前に置く
  expect(await note.evaluate((el) => (el.compareDocumentPosition(document.querySelector("main .nd-chat-flow")!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)).toBe(true);
  expect(world.calls).toHaveLength(before);
});
