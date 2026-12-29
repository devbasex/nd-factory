import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { expect, type Locator, test } from "@playwright/test";
import { listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { oddChoices } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 標準の質問（AskUserQuestion）のカード（#624）に、スマートフォンの幅で答え終えるまでの流れ。狭い幅では、入力欄に触れている間だけ帯とモデルの行を隠すので、押す所が動かないことも見る（#1971）。
// 説明・見本・リンク・下書き・「おまかせ」・「1 つ戻る」と、送る答えの形は、単体テスト（local-session・local-render）が見る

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

test.describe("スマートフォンの幅", () => {
  test.skip(({ viewport }) => viewport!.width >= 640, "狭い幅だけの形");

  // 押した時に、隠した行が戻ると、離すまでに押す所が動き、押したことにならない（#1971）
  test("入力欄に触れたまま、質問の選択肢とボタンを 1 回押すと効く。そのまま全部の答えを 1 回で送れ、書きかけの文は残る", async ({ page }) => {
    const world = newWorld({ session: sessionRow({ open_questions: [QUESTION] }) });
    world.replies["local_inputs.list"] = listOf([]);
    world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e624" } };
    pushLines(world, [asked]);
    await serveLocal(page, world);
    await signIn(page, urlOf());

    const card = page.locator(".nd-question-card");
    const field = page.locator(".nd-composer textarea");
    // click は離すまでに描き直しが入るとは限らないので、押してから 2 コマ描かせて離す
    const pressFromField = async (target: Locator) => {
      await field.focus();
      await target.hover();
      await page.mouse.down();
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      await page.mouse.up();
    };
    await field.fill("書きかけ");
    await pressFromField(card.getByText("古い順", { exact: true }));
    await expect(card.getByRole("radio", { name: "古い順" })).toBeChecked();
    // 離した後は欄から離れ、隠した行が戻る
    await expect(field).not.toBeFocused();
    await expect(page.locator('[data-nav="list"]')).toBeVisible();
    await pressFromField(card.getByRole("button", { name: "次へ" }));
    await expect(card.locator('[data-part="question-step"]')).toHaveText("2 / 2");
    await card.getByRole("checkbox", { name: "設計書" }).check();
    await card.getByRole("checkbox", { name: "実装" }).check();
    expect(await oddChoices(page)).toEqual([]);
    await card.getByRole("textbox", { name: "ほかの回答を入力する" }).fill("e2e の見本");
    // 送るボタンは今の幅の中に収まる
    const send = card.getByRole("button", { name: "回答を送信" });
    await expect(send).toBeInViewport();
    await send.click();
    await expect.poll(() => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item)).toEqual([
      expect.objectContaining({ question_id: QUESTION, answers: ["古い順", "実装, 設計書, e2e の見本"] }),
    ]);
    await expect(field).toHaveValue("書きかけ");
  });
});
