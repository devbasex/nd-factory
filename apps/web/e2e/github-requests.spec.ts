import { expect, type Locator, type Page, test } from "@playwright/test";
import { serveLocal } from "./support/local-server.ts";
import { publicationRow, requestRow, requestsWorld, TALK } from "./support/mission-world.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// ミッションのセッションの、GitHub への書き込みの依頼（#1597）の、はみ出しと、宛先を開く新しいタブ。
// 許可・取り消し・読んだ印・答えの送り方と、閉じた後の見返しは単体テスト（apps/web/test/mission-app.test.tsx・github-requests.test.tsx）が確かめる

const requestId = (n: number) => `01935b4e-7c2a-7d10-8f3e-00000000f51${n}`;

// 押したリンクが新しいタブで開く先。GitHub へは出ていかせない
const opened = async (page: Page, link: Locator) => {
  const popup = page.waitForEvent("popup");
  await link.click();
  const tab = await popup;
  await tab.waitForURL("https://github.com/**");
  const url = tab.url();
  await tab.close();
  return url;
};

test("390 px の幅で、長い題と本文の依頼が並んでも、会話の末尾でもダイアログでも横にはみ出さず、宛先が新しいタブで開く", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.context().route("https://github.com/**", (route) => route.fulfill({ contentType: "text/html", body: "ok" }));
  const publication = { action: "issue", title: `長い題 ${"a".repeat(200)}`, body: ["始めの行", "b".repeat(300), ...Array.from({ length: 20 }, (_, i) => `手順 ${i + 1}`), "終わりの行"].join("\n") };
  const failed = { state: "failed", problem: "failed", publication };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, requestsWorld([
    requestRow(),
    requestRow({ request_id: requestId(1), repository: "acme/web", state: "allowed" }),
    publicationRow({ request_id: requestId(2), publication }),
    publicationRow({ request_id: requestId(3), ...failed }),
    publicationRow({ request_id: requestId(4), state: "failed", problem: "unknown", publication: { action: "comment", number: 7, body: "短い本文" } }),
    publicationRow({ request_id: requestId(5), ...failed, dismissed: true }),
  ]));
  await signIn(page, TALK);
  const fits = async (part: Locator) => expect(await part.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  // 長い本文は初めの数行だけを出し、押すと全文を出す
  const reads = async (part: Locator) => {
    await part.getByRole("button", { name: "残り 18 行を表示" }).click();
    await expect(part).toContainText("終わりの行");
    await fits(part);
  };

  const tail = page.locator('[data-part="github-requests"]');
  await expect(tail.getByRole("region")).toHaveCount(4);
  await reads(tail);
  expect(await opened(page, tail.getByRole("link", { name: "acme/oss-kit", exact: true }))).toBe("https://github.com/acme/oss-kit/issues");
  expect(await opened(page, tail.getByRole("link", { name: "#7", exact: true }))).toBe("https://github.com/acme/oss-kit/issues/7");

  await page.locator(".nd-head-menu .nd-menu-button").click();
  await page.getByRole("button", { name: "GitHub への書き込み（許可 1 件）", exact: true }).click();
  await reads(page.getByRole("dialog", { name: "GitHub への書き込み" }));
});
