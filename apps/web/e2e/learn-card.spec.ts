import { expect, type Locator, type Page, type Request, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// 学ぶ問いのカードと、自分の段を見て戻す欄（docs/nd-factory/beginner-mode.md の「学ぶ支援」、#3279）。desktop と phone の幅の枠で打つ

const STOPS = { label: "止まる", changes: "ページが白いままになる", reason: "失敗したときの動きを書いていないため" };
const KEEPS = { label: "前の天気が出る", changes: "古い天気が残る", reason: "前の結果を取っておくため" };
const RESULT = {
  tool: "ask",
  status: "ok",
  metrics: { ask_version: 1, receiver: "screen" },
  items: [{ id: "0123456789abcdef0123456789abcdef", source: "ndf-ask:learn", issue: 12, aspect: "exceptions", phase: "pr", question: "天気の通信がつながらないと、ページはどうなる？", options: [STOPS, KEEPS], repo: "/work/web", state: "waiting" }],
};
const LINES = [
  JSON.stringify({
    type: "assistant",
    uuid: "a-1",
    timestamp: "2026-12-28T00:00:01.000Z",
    message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: "Pull Request を作りました。" }, { type: "tool_use", id: "toolu_learn", name: "Bash", input: { command: "ndf ask open --file q.json" } }] },
  }),
  JSON.stringify({ type: "user", uuid: "r-1", timestamp: "2026-12-28T00:00:02.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_learn", content: JSON.stringify(RESULT) }] } }),
];

const VIEWPOINTS = ["completeness", "exceptions", "non_functional", "resources", "security"];
const rowOf = (viewpoint: string, stage: string) => ({ viewpoint, stage, changed_at: null, issue: null });
const fits = async (box: Locator) => expect(await box.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

async function openTalk(page: Page, on: boolean, mode: "beginner" | "standard") {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld({ session: sessionRow() });
  world.replies["users.get"] = { ok: true, item: { ...SELF, guide_mode: mode } };
  world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "guide.beginner_mode", on }] } };
  world.replies["local_inputs.list"] = listOf([]);
  world.replies["understandings.list"] = listOf(VIEWPOINTS.map((viewpoint) => rowOf(viewpoint, "not_discussed")));
  world.replies["understandings.advance"] = { ok: true, item: rowOf("exceptions", "discussed") };
  pushLines(world, LINES);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  return world;
}

test("学ぶ問いを会話の中のカードで幅に収めて出し、理由まで選ぶと 2 つの段を記録し、会話へは何も送らない。「あとで」は 1 行に畳む", async ({ page }) => {
  const world = await openTalk(page, true, "beginner");
  const card = page.locator(".nd-learn-card");
  await expect(card).toContainText("天気の通信がつながらないと、ページはどうなる？");
  await fits(card);
  await card.getByRole("button", { name: STOPS.label }).click();
  await expect(card).toContainText(STOPS.changes);
  // 記録を送っている間の押下は受けないので、記録できてから理由を選ぶ
  await expect(card).toContainText("「一緒に考えた」と記録しました");
  await card.getByRole("button", { name: STOPS.reason }).click();
  await expect(card.locator('[data-part="outcomes"]')).toContainText(KEEPS.reason);
  await fits(card);
  const sent = (name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);
  await expect.poll(() => sent("understandings.advance")).toEqual([expect.objectContaining({ viewpoint: "exceptions", stage: "discussed" }), expect.objectContaining({ viewpoint: "exceptions", stage: "explained" })]);
  expect(sent("local_inputs.create")).toEqual([]);

  await card.getByRole("button", { name: "あとで" }).click();
  await expect(card).toHaveCount(0);
  const line = page.locator('.nd-learn-line[data-folded="later"]');
  await expect(line).toContainText("例外の扱い: あとで見る");
  await page.reload();
  await line.getByRole("button", { name: /開く/ }).click();
  await expect(card).toBeVisible();
});

for (const { name, on, mode } of [
  { name: "トグルが Off の人", on: false, mode: "beginner" },
  { name: "通常モードの人", on: true, mode: "standard" },
] as const) {
  test(`${name}には学ぶ問いのカードを出さず、ほかのツールの実行と同じ行に畳む`, async ({ page }) => {
    const world = await openTalk(page, on, mode);
    await expect.poll(() => world.calls.filter((call) => call.name === "feature_flags.get").length).toBeGreaterThan(0);
    await expect(page.locator('.nd-tool-card[data-tool="group"]')).toBeVisible();
    await expect(page.locator(".nd-learn-card, .nd-learn-line")).toHaveCount(0);
    expect(world.calls.filter((call) => call.name.startsWith("understandings."))).toEqual([]);
  });
}

test("設定の「一般」で自分の段を幅に収めて見て、確認なしで戻し、「元に戻す」で前の段に戻せる", async ({ page }) => {
  const stages = new Map(VIEWPOINTS.map((viewpoint) => [viewpoint, viewpoint === "exceptions" ? "explained" : "not_discussed"]));
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op: string, request: Request) => {
      if (op === "feature_flags.get") return { status: 200, json: [{ ok: true, item: { flags: [{ name: "guide.beginner_mode", on: true }] } }] };
      if (op === "users.get") return { status: 200, json: [{ ok: true, item: { ...SELF, guide_mode: "beginner" } }] };
      if (op === "understandings.list") return { status: 200, json: [listOf([...stages].map(([viewpoint, stage]) => rowOf(viewpoint, stage)))] };
      if (op !== "understandings.revert" && op !== "understandings.advance") return undefined;
      const { viewpoint, stage } = (request.postDataJSON() as { viewpoint: string; stage: string }[])[0]!;
      stages.set(viewpoint, stage);
      return { status: 200, json: [{ ok: true, item: rowOf(viewpoint, stage) }] };
    },
  });
  await signIn(page, "/me?item=profile");
  const box = page.locator('main [data-part="understandings"]');
  const row = box.locator('[data-viewpoint="exceptions"]');
  await row.scrollIntoViewIfNeeded();
  await expect(row).toContainText("例外の扱い: 自分で説明できた");
  await fits(box);
  await row.getByRole("button", { name: "例外の扱いを「一緒に考えた」に戻す" }).click();
  await expect(row.getByRole("status")).toHaveText("「一緒に考えた」に戻しました");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(stages.get("exceptions")).toBe("discussed");
  await fits(box);
  await row.getByRole("button", { name: "元に戻す" }).click();
  await expect(row.getByRole("status")).toHaveText("前の段に戻しました");
  await expect(row).toContainText("例外の扱い: 自分で説明できた");
  expect(stages.get("exceptions")).toBe("explained");
});
