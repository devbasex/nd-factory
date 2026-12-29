import { expect, type Page, test } from "@playwright/test";
import { snapshotKinds } from "./support/device-db.ts";
import { humanLine, listOf, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";
import { goOffline, signInSaved, stubNetwork } from "./support/network.ts";

// つながっていない端末で手元の会話（R17）を開き直す（docs/nd-factory/detail/local-conversation.md の「ページの置き方」）。
// キャッシュに残す範囲と、探した後の行き先は、単体テスト（local-session・search-command）が見る

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const search = (page: Page) => page.getByRole("combobox", { name: "セッション・プロジェクト・設定・操作を探す" });

test.use({ serviceWorkers: "allow" });

test("つながらないまま手元の会話を開き直すと、端末のキャッシュにある分と「これより前は、つながると読めます」が出て、検索とコマンドも端末の写しから候補を出す", async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld({
    replies: {
      "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "member" }]),
      "projects.list": listOf([{ project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a011", team_id: TEAM, name: "acme-portal", shared_document_repository: null }]),
      "repositories.list": listOf([]),
    },
  });
  // 開いたときに読む末尾の 20 チャンクより前が残る長さ
  pushLines(world, Array.from({ length: 60 }, (_, i) => humanLine(i + 1, "。")));
  await serveLocal(page, world);
  await signInSaved(page, urlOf());
  const flow = page.locator("main .nd-chat-flow").first();
  await expect(flow).toContainText("発言 60。");
  await expect.poll(() => snapshotKinds(page)).toEqual(expect.arrayContaining(["local-sessions", "local-messages", "team-places"]));

  await goOffline(page);
  const before = world.calls.length;
  await page.goto(urlOf());
  await expect(flow).toContainText("発言 60。");
  const note = page.getByText("これより前は、オンラインになると表示できます");
  await expect(note).toBeVisible();
  // 注記は、出ている分より前に置く
  expect(await note.evaluate((el) => (el.compareDocumentPosition(document.querySelector("main .nd-chat-flow")!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)).toBe(true);

  await page.keyboard.press("Control+k");
  await search(page).fill("portal");
  await expect(page.getByRole("listbox", { name: "候補" }).getByRole("option")).toHaveText([/acme-portal/, /acme-portal の文書/, /acme-portal の共有文書/]);
  await search(page).fill("acme-organizer");
  await expect(page.getByRole("option", { selected: true })).toHaveAccessibleName(/acme-organizer/);
  await page.keyboard.press("Enter");
  await expect(search(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/sessions\/organizer-1$/);
  expect(world.calls).toHaveLength(before);
});
