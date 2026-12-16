import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { expect, test } from "@playwright/test";
import { listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { oddChoices } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 標準の質問（AskUserQuestion）のカード（#624）。選択肢の説明と見本・直前の本文のリンク・下書き・複数の問いと複数選択への答え

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const INPUT = {
  questions: [
    {
      question: "請求書の一覧の並び順は",
      header: "並び順",
      multiSelect: false,
      options: [
        { label: "新しい順", description: "src/invoice/list.ts:42 の今の実装に合わせる", preview: "2026-12-02\n2026-12-01" },
        { label: "古い順", description: "テストの期待に合わせる" },
      ],
    },
    { question: "直す対象は", header: "対象", multiSelect: true, options: [{ label: "実装" }, { label: "テスト" }, { label: "設計書", description: "`#12` の決まりも見直す" }] },
  ],
};
const QUESTION = `${localQuestionDigest(localQuestionsOf(INPUT))}-1767000000000`;
const asked = JSON.stringify({
  type: "assistant",
  uuid: "a-1",
  timestamp: "2026-01-02T00:00:01.000Z",
  message: {
    id: "msg-1",
    role: "assistant",
    model: "example-model",
    content: [
      { type: "text", text: "#108 の並び順が、実装とテストで食い違っています。" },
      { type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: INPUT },
    ],
  },
});

test("説明と見本と直前の本文のリンクが出て、複数の問いと複数選択に画面から答えられる", async ({ page }) => {
  const world = newWorld({ session: sessionRow({ open_questions: [QUESTION], status: { schema: 1, workspace: { repository: "acme/web-app", commit: "4e1c9a7" } } }) });
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e624" } };
  world.replies["local_inputs.list"] = listOf([]);
  pushLines(world, [asked]);
  await serveLocal(page, world);
  await signIn(page, urlOf());

  const card = page.locator(".nd-question-card");
  await expect(card).toContainText("src/invoice/list.ts:42 の今の実装に合わせる");
  await expect(card.locator('[data-part="preview"]')).toHaveText("2026-12-02\n2026-12-01");
  // 直前の本文はカードのすぐ上に続き、#番号はセッションのリポジトリの Issue を指す
  await page.getByRole("button", { name: "#108" }).first().click();
  await expect(page.getByRole("dialog")).toContainText("https://github.com/acme/web-app/issues/108");
  await page.getByRole("dialog").getByRole("button", { name: "キャンセル" }).click();
  await card.getByRole("button", { name: "src/invoice/list.ts:42" }).click();
  await expect(page.getByRole("dialog")).toContainText("https://github.com/acme/web-app/blob/4e1c9a7/src/invoice/list.ts#L42");
  await page.getByRole("dialog").getByRole("button", { name: "キャンセル" }).click();
  await expect(card.getByRole("button", { name: "#12" })).toHaveCount(0);

  // 下書きは入力欄に入るだけで、答えは送らない
  await card.getByRole("button", { name: "質問する" }).first().click();
  await expect(page.locator(".nd-composer textarea")).toHaveValue("「請求書の一覧の並び順は」について質問です。");

  await card.getByRole("radio", { name: "古い順" }).check();
  await card.getByRole("checkbox", { name: "設計書" }).check();
  await card.getByRole("checkbox", { name: "実装" }).check();
  expect(await oddChoices(page)).toEqual([]);
  await card.getByRole("textbox", { name: "ほかの回答を入力する" }).nth(1).fill("e2e の見本");
  await card.getByRole("button", { name: "回答を送信" }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item)).toEqual([
    expect.objectContaining({ question_id: QUESTION, answers: ["古い順", "実装, 設計書, e2e の見本"] }),
  ]);
});
