import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { expect, type Locator, test } from "@playwright/test";
import { listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { oddChoices } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 標準の質問（AskUserQuestion）のカード（#624）。選択肢の説明と見本・直前の本文のリンク・下書き・複数の問いと複数選択への答え。
// まとめて届いた問いは 1 つずつ見せ、「おまかせ」と「1 つ戻る」で答える（#1811）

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
const askedWith = (input: unknown) => JSON.stringify({
  type: "assistant",
  uuid: "a-1",
  timestamp: "2026-01-02T00:00:01.000Z",
  message: {
    id: "msg-1",
    role: "assistant",
    model: "example-model",
    content: [
      { type: "text", text: "#108 の並び順が、実装とテストで食い違っています。" },
      { type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input },
    ],
  },
});
const asked = askedWith(INPUT);

test("説明と見本と直前の本文のリンクが出て、複数の問いと複数選択にフロントから答えられる", async ({ page }) => {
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

  await expect(card.locator('[data-part="question-step"]')).toHaveText("1 / 2");
  await card.getByRole("radio", { name: "古い順" }).check();
  expect(await oddChoices(page)).toEqual([]);
  await card.getByRole("button", { name: "次へ" }).click();
  await expect(card.locator('[data-part="question-step"]')).toHaveText("2 / 2");
  await card.getByRole("checkbox", { name: "設計書" }).check();
  await card.getByRole("checkbox", { name: "実装" }).check();
  expect(await oddChoices(page)).toEqual([]);
  await card.getByRole("textbox", { name: "ほかの回答を入力する" }).fill("e2e の見本");
  await card.getByRole("button", { name: "回答を送信" }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item)).toEqual([
    expect.objectContaining({ question_id: QUESTION, answers: ["古い順", "実装, 設計書, e2e の見本"] }),
  ]);
});

const FOUR = {
  questions: [
    { question: "作りたいものは", header: "種類", multiSelect: false, options: [{ label: "ブラウザのゲーム" }, { label: "スマホのゲーム" }] },
    { question: "遊ぶ人は", header: "相手", multiSelect: false, options: [{ label: "1 人" }, { label: "対戦" }] },
    { question: "見た目は", header: "見た目", multiSelect: false, options: [{ label: "ドット絵" }, { label: "手描き" }] },
    { question: "入れたいものは", header: "機能", multiSelect: true, options: [{ label: "ランキング" }, { label: "セーブ" }] },
  ],
};
const FOUR_ID = `${localQuestionDigest(localQuestionsOf(FOUR))}-1767000000000`;

test("4 つまとめて届いた問いに 1 つずつ答え、「1 つ戻る」で前の答えを直し、「おまかせ」と自分の言葉を含めた全部の答えを 1 回で送る（#1811）", async ({ page }) => {
  const world = newWorld({ session: sessionRow({ open_questions: [FOUR_ID] }) });
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-000000001811" } };
  world.replies["local_inputs.list"] = listOf([]);
  pushLines(world, [askedWith(FOUR)]);
  await serveLocal(page, world);
  await signIn(page, urlOf());

  const card = page.locator(".nd-question-card");
  const stepOf = card.locator('[data-part="question-step"]');
  // 一度に見せる問いは 1 つだけ
  await expect(stepOf).toHaveText("1 / 4");
  await expect(card.locator("fieldset")).toHaveCount(1);
  await expect(card.getByRole("button", { name: "回答を送信" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "1 つ戻る" })).toHaveCount(0);
  await card.getByRole("radio", { name: "ブラウザのゲーム" }).check();
  await card.getByRole("button", { name: "次へ" }).click();

  await expect(stepOf).toHaveText("2 / 4");
  await expect(card.getByRole("radio", { name: "ブラウザのゲーム" })).toHaveCount(0);
  await card.getByRole("radio", { name: "おまかせ" }).check();
  await card.getByRole("button", { name: "次へ" }).click();

  await expect(stepOf).toHaveText("3 / 4");
  await card.getByRole("textbox", { name: "ほかの回答を入力する" }).fill("水彩風");
  await card.getByRole("button", { name: "次へ" }).click();

  // 「1 つ戻る」で 1 問目まで戻って直し、後の答えは残ったまま進む
  await expect(stepOf).toHaveText("4 / 4");
  await card.getByRole("checkbox", { name: "セーブ" }).check();
  for (const shown of ["3 / 4", "2 / 4", "1 / 4"]) {
    await card.getByRole("button", { name: "1 つ戻る" }).click();
    await expect(stepOf).toHaveText(shown);
  }
  await expect(card.getByRole("radio", { name: "ブラウザのゲーム" })).toBeChecked();
  await card.getByRole("radio", { name: "スマホのゲーム" }).check();
  await card.getByRole("button", { name: "次へ" }).click();
  await expect(card.getByRole("radio", { name: "おまかせ" })).toBeChecked();
  await card.getByRole("button", { name: "次へ" }).click();
  await expect(card.getByRole("textbox", { name: "ほかの回答を入力する" })).toHaveValue("水彩風");
  await card.getByRole("button", { name: "次へ" }).click();
  await expect(card.getByRole("checkbox", { name: "セーブ" })).toBeChecked();
  expect(await oddChoices(page)).toEqual([]);
  // 送るボタンは今の幅の中に収まる
  const send = card.getByRole("button", { name: "回答を送信" });
  await expect(send).toBeInViewport();
  await send.click();

  await expect.poll(() => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item)).toEqual([
    expect.objectContaining({ question_id: FOUR_ID, answers: ["スマホのゲーム", "おまかせ（AI が決めてください。決めたことは、AI が決めたこととして示してください）", "水彩風", "セーブ"] }),
  ]);
});

test.describe("スマートフォンの幅", () => {
  test.skip(({ viewport }) => viewport!.width >= 640, "狭い幅だけの形");

  // 狭い幅では、入力欄に触れている間だけ帯とモデルの行を隠す。押した時に行が戻ると、離すまでに押す所が動き、押したことにならない（#1971）
  test("入力欄に触れたまま、会話の中の質問の選択肢とボタンを 1 回押すと効き、書きかけの文は残る", async ({ page }) => {
    const world = newWorld({ session: sessionRow({ open_questions: [QUESTION] }) });
    world.replies["local_inputs.list"] = listOf([]);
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
    await expect(field).toHaveValue("書きかけ");
  });
});
