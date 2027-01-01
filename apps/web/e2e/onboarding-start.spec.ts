import { expect, test } from "@playwright/test";
import { listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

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
const ran = (n: number, command: string, result: unknown) =>
  [
    { type: "assistant", uuid: `a-${n}`, timestamp: `2026-12-26T00:00:0${n}.000Z`, message: { id: `msg-${n}`, role: "assistant", model: "example-model", content: [{ type: "tool_use", id: `toolu_${n}`, name: "Bash", input: { command } }] } },
    { type: "user", uuid: `r-${n}`, timestamp: `2026-12-26T00:00:0${n}.500Z`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${n}`, content: JSON.stringify(result) }] } },
  ].map((line) => JSON.stringify(line));
const DRAFTED = ran(1, "onboarding draft", DRAFT);
const LEARN = {
  card: "onboarding_learn",
  question: "音を最初の版に入れると、どうなる？",
  options: [
    { label: "入れる", changes: "遊べるまでが長くなる", reason: "作る量が増えるため" },
    { label: "後にする", changes: "先に遊んで確かめられる", reason: "遊びの中心だけを先に作るため" },
  ],
};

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

test("ビギナーモードでは、畳んだ「AI が決めたこと」・語の説明・学ぶ問いのカードが、PC と 390 px の幅に収まる（#1712）", async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld({ session: sessionRow() });
  world.replies["users.get"] = { ok: true, item: { ...SELF, guide_mode: "beginner" } };
  world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "guide.beginner_mode", on: true }] } };
  world.replies["understandings.list"] = listOf([{ viewpoint: "completeness", stage: "not_discussed", changed_at: null, issue: null }]);
  pushLines(world, [...DRAFTED, ...ran(2, "onboarding learn", LEARN)]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  const card = page.locator(".nd-requirements-card");
  const learn = page.locator(".nd-learn-card");
  await expect(card.getByText("動物を主役にする")).toBeHidden();
  await card.locator('[data-part="ai-decided"] summary').click();
  await expect(card.getByText("動物を主役にする")).toBeVisible();
  await card.locator('[data-term="repository"]').click();
  await expect(card.getByRole("note")).toBeVisible();
  await expect(learn).toContainText(LEARN.question);
  for (const size of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    for (const box of [card, learn]) {
      await expect(box).toBeVisible();
      expect(await box.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await overflowingLabels(page)).toEqual([]);
  }
  expect(await smallTargets(page)).toEqual([]);
});
