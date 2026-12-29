import { expect, test } from "@playwright/test";
import { newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// オンボーディングの要件の案のカード（#1814。docs/nd-factory/onboarding.md の「要件の案を見せて決める」）の配置。
// 直して送る文は test/requirements-card.test.tsx、案・Issue・セッションの作成は nd ランタイムの onboarding-start.test.ts が見る

const DRAFT = {
  card: "onboarding_requirements",
  headings: { what: "作るもの", usage: "遊び方", first: "最初に作る範囲", later: "後で足すもの" },
  body: { what: "岩をよけるゲーム", usage: "ぶつかるまで続ける", first: ["主役が動く", "点数を出す"], later: ["音を付ける"] },
  ai_decided: ["主役の見た目: 動物を主役にする"],
  repository: null,
};
/** AI が打ったコマンドと、その結果の 2 行 */
const DRAFTED = [
  { type: "assistant", uuid: "a-1", timestamp: "2026-12-26T00:00:01.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "tool_use", id: "toolu_draft_1", name: "Bash", input: { command: "onboarding draft" } }] } },
  { type: "user", uuid: "r-1", timestamp: "2026-12-26T00:00:01.500Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_draft_1", content: JSON.stringify(DRAFT) }] } },
].map((line) => JSON.stringify(line));

test("要件の案のカードは、390 px の幅で横にはみ出さず、文が切れず、指で押せる大きさがある", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const world = newWorld();
  pushLines(world, DRAFTED);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, urlOf());
  const card = page.locator(".nd-requirements-card");
  await expect(card.locator('[data-part="ai-decided"]')).toContainText("動物を主役にする");
  const sound = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    expect(await overflowingLabels(page)).toEqual([]);
    expect(await smallTargets(page)).toEqual([]);
  };
  await sound();
  await card.getByRole("button", { name: "もう少し話す" }).click();
  await expect(card.getByLabel("直したいこと")).toBeVisible();
  await sound();
});
