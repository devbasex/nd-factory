import AxeBuilder from "@axe-core/playwright";
import type { QueueTalk, SessionQueue } from "@nd-factory/contracts/rows/local";
import { expect, type Page, test } from "@playwright/test";
import {
  listOf,
  type LocalWorld,
  newWorld,
  serveLocal,
  sessionRow,
} from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 進捗のパネルから、ndf run と ndf supervisor の AI の会話（実行の会話）を読むだけの形で開く（#1458）。
// 会話を読めないときの理由と、計画の判断の会話は、単体テスト（run-talks.test.tsx）で確かめる

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const RUN_TALK = "0b6c1f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";

const talkOf = (session: string, over: Partial<QueueTalk> = {}): QueueTalk => ({
  form: "secretary",
  session,
  steps: ["design", "build"],
  started_at: new Date(Date.now() - 30 * 60_000).toISOString(),
  ended_at: null,
  keep_until: null,
  transcript: true,
  fallback: null,
  ...over,
});

const queueOf = (
  runTalks: QueueTalk[],
): {
  machine_id: string;
  session_id: string;
  queue: SessionQueue;
  received_at: string;
} => ({
  machine_id: MACHINE,
  session_id: SES,
  queue: {
    command: "supervisor",
    status_version: "1",
    state: "running",
    concurrency: 2,
    running: 1,
    items: [],
    runs: [
      {
        repo: "-",
        issue: 569,
        title: "一覧の並び順を直す",
        result: "running",
        step: "build",
        reason: null,
        pr: null,
        usd: 0.5,
        started_at: new Date(Date.now() - 30 * 60_000).toISOString(),
        updated_at: new Date().toISOString(),
        steps: [
          {
            id: "design",
            label: "設計を読む",
            state: "done",
            seconds: 60,
            retries: 0,
            output: null,
          },
          {
            id: "build",
            label: "コードを書く",
            state: "running",
            seconds: null,
            retries: 0,
            output: null,
          },
          {
            id: "review",
            label: "レビュー",
            state: "pending",
            seconds: null,
            retries: 0,
            output: null,
          },
        ],
        talks: runTalks,
      },
    ],
  },
  received_at: new Date().toISOString(),
});

// 会話ログの 2 行（指示と答え）を、チャンク 1 つの本文（base64）にする
const transcriptOf = (ask: string, answer: string): string =>
  Buffer.from(
    [
      JSON.stringify({
        type: "user",
        uuid: "u-1",
        timestamp: "2026-01-02T00:00:00.000Z",
        message: { role: "user", content: ask },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a-1",
        timestamp: "2026-01-02T00:00:05.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: answer }],
        },
      }),
    ].join("\n") + "\n",
  ).toString("base64");

const TRANSCRIPTS: Readonly<Record<string, string>> = {
  [RUN_TALK]: transcriptOf(
    "Issue #569 の設計を読んでコードを書いてください",
    "一覧の並び順を直すコードを書きました",
  ),
};

async function open(
  page: Page,
  search: string,
  queue: ReturnType<typeof queueOf>,
): Promise<LocalWorld> {
  const world = newWorld({
    session: sessionRow({
      container_id: SES,
      place: { name: "web" },
      place_state: "running",
      session_id: "claude-1",
      state: { kind: "working", at: new Date().toISOString() },
    }),
  });
  world.replies["session_queues.list"] = listOf([queue]);
  // 最初の読み出しで会話ログを返し、続きの読み出し（cursor あり）は空にする
  world.replies["run_talk_messages.list"] = (item: Record<string, unknown>) => {
    const body = TRANSCRIPTS[String(item["talk"])];
    return item["cursor"] !== undefined || body === undefined
      ? listOf([])
      : listOf([
          {
            offset: 0,
            length: Buffer.from(body, "base64").length,
            received_at: new Date().toISOString(),
            body,
          },
        ]);
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1${search}`);
  return world;
}

const talkPanel = (page: Page) =>
  page.getByRole("complementary", { name: "実行の会話" });

/** 履歴に、文を送る欄も、止める・再開する・削除するなどの操作のボタンも無い */
async function expectReadOnly(page: Page): Promise<void> {
  const body = talkPanel(page).locator('[data-part="run-talk"]');
  await expect(body.getByRole("textbox")).toHaveCount(0);
  await expect(
    body.getByRole("button", {
      name: /送る|送信|止める|停止|再開|削除|答える/,
    }),
  ).toHaveCount(0);
  await expect(body.locator("form")).toHaveCount(0);
  await expect(body.locator('[data-part="talk-readonly"]')).toContainText(
    "読むだけ",
  );
}

test("Issue の実行の詳細から、その実行の AI の会話を読むだけの形で開ける", async ({
  page,
}) => {
  const world = await open(
    page,
    "?panel=run&repo=-&issue=569",
    queueOf([talkOf(RUN_TALK)]),
  );
  const detail = page.getByRole("complementary", { name: "実行の詳細" });
  const talks = detail.locator('[data-part="run-talks"]');
  await expect(talks).toContainText("AI の会話");
  await expect(talks.locator(`[data-talk="${RUN_TALK}"]`)).toContainText(
    "常駐の会話",
  );
  await expect(talks.locator(`[data-talk="${RUN_TALK}"]`)).toContainText(
    "design・build",
  );
  await talks
    .locator(`[data-talk="${RUN_TALK}"]`)
    .getByRole("link", { name: "会話を読む" })
    .click();

  const flow = talkPanel(page).locator('[data-part="talk-flow"]');
  await expect(flow).toContainText(
    "Issue #569 の設計を読んでコードを書いてください",
  );
  await expect(flow).toContainText("一覧の並び順を直すコードを書きました");
  await expect(page).toHaveURL(new RegExp(`talk=${RUN_TALK}`));
  // 開いた会話を指して読む（nd ランタイムに続きを送らせる）
  expect(
    world.calls.some(
      (c) =>
        c.name === "run_talk_messages.list" &&
        c.item["talk"] === RUN_TALK &&
        c.item["session_id"] === SES,
    ),
  ).toBe(true);
  await expectReadOnly(page);
  expect(
    (
      await new AxeBuilder({ page })
        .include('[data-part="run-talk"]')
        .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
        .analyze()
    ).violations.map((v) => v.id),
  ).toEqual([]);
  // 戻ると、その実行の詳細へ戻る
  await talkPanel(page).getByRole("link", { name: "戻る" }).click();
  await expect(
    page
      .getByRole("complementary", { name: "実行の詳細" })
      .locator('[data-part="run-talks"]'),
  ).toBeVisible();
});
