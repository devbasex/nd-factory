import { expect, type Page, test } from "@playwright/test";
import { listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 守りの検査の結果のカードと、別の道を選ぶ操作（docs/nd-factory/beginner-mode.md の「止めるときに出すもの」、#1711）。
// desktop と phone の幅の枠で打つ

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const STOP = {
  rule: "request_interval",
  level: "stop",
  where: "https://shop.example.com/items",
  received: "値段の変化を追いたいのですね。良い題材です",
  reason: "短い間隔だと、相手のサーバーが重くなり、アクセスを止められることがあります",
  alternatives: ["公式の API を、利用の上限の中で間隔を空けて使う", "配布されているデータを使う"],
  next_step: "使える API を探し、1 分に 1 回の形で作る",
};
const RESULT = { tool: "safety", metrics: { enabled: true, phase: "design", verdict: "stop" }, items: [STOP] };
const LINES = [
  JSON.stringify({
    type: "assistant",
    uuid: "a-1",
    timestamp: "2026-12-21T00:00:01.000Z",
    message: {
      id: "msg-1",
      role: "assistant",
      model: "example-model",
      content: [
        { type: "text", text: "設計の表を守りの検査にかけます。" },
        { type: "tool_use", id: "toolu_safety", name: "Bash", input: { command: "ndf safety check design --plan plan.json" } },
      ],
    },
  }),
  JSON.stringify({ type: "user", uuid: "r-1", timestamp: "2026-12-21T00:00:02.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_safety", content: `検査しました\n${JSON.stringify(RESULT)}` }] } }),
];

async function open(page: Page, on: boolean) {
  const world = newWorld({ session: sessionRow() });
  world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "guide.safety_check", on }] } };
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-000000001711" } };
  world.replies["local_inputs.list"] = listOf([]);
  pushLines(world, LINES);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  return world;
}

test("止めた結果を 4 つの欄のカードで出し、別の道を選ぶと確認なしでその道で進める文を送る", async ({ page }) => {
  const world = await open(page, true);

  const card = page.locator(".nd-safety-card");
  await expect(card).toBeVisible();
  await expect(card.locator('[data-part="received"]')).toHaveText(STOP.received);
  await expect(card.locator('[data-part="reason"]')).toHaveText(STOP.reason);
  await expect(card.locator('[data-part="next-step"]')).toHaveText(STOP.next_step);
  // カードは幅に収まり、横にはみ出さない
  const overflow = await card.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  await card.getByRole("button", { name: `この道で進める: ${STOP.alternatives[0]}` }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect
    .poll(() => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item))
    .toEqual([expect.objectContaining({ question_id: null, answers: [expect.stringContaining(STOP.alternatives[0]!)] })]);
});

test("フィーチャートグルが Off の間は、カードを出さず、ほかのツールの実行と同じ行に畳む", async ({ page }) => {
  const world = await open(page, false);
  await expect.poll(() => world.calls.filter(({ name }) => name === "feature_flags.get").length).toBeGreaterThan(0);
  await expect(page.locator('.nd-tool-card[data-tool="group"]')).toBeVisible();
  await expect(page.locator(".nd-safety-card")).toHaveCount(0);
});
