import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { expect, test } from "@playwright/test";
import { serveLocalApi } from "./support/local-api.ts";
import { humanLine, machineRow, newWorld, serveLocal } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 会話を扱う範囲（#744）。保存先に PC のシェルの会話が残っていてもフロントに出ず、コンテナの中の会話は読み・答え・送信ができる。
// 手元の会話の操作は、本物の API の処理が偽の表を読んで返す

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const PC = { machine_id: MACHINE, container_id: "host", session_id: "pc-1", name: "acme-pc-shell" } as const;
const CONTAINERS = [
  { place: "セッションのコンテナ", machine_id: MACHINE, container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e744", session_id: "session-1", name: "acme-session" },
  { place: "開発コンテナ", machine_id: MACHINE, container_id: "dev-1-a1b2c3", session_id: "dev-session-1", name: "acme-dev" },
] as const;

const INPUT = { questions: [{ question: "並び順は", header: "並び順", multiSelect: false, options: [{ label: "新しい順" }, { label: "古い順" }] }] };
const QUESTION = `${localQuestionDigest(localQuestionsOf(INPUT))}-1767000000000`;
const asked = JSON.stringify({
  type: "assistant",
  uuid: "a-1",
  timestamp: "2026-01-02T00:00:01.000Z",
  message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: INPUT }] },
});

const urlOf = (session: { container_id: string; session_id: string }): string => `/m/${MACHINE}/c/${session.container_id}/sessions/${session.session_id}`;

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, newWorld({ machine: machineRow({ machine_id: MACHINE }) }));
});

test("期限の前の PC の会話が残っていても一覧に出ず、URL を開くと見つからない", async ({ page }) => {
  const api = await serveLocalApi(page);
  api.addMachine(MACHINE, "acme-pc");
  api.addSession(PC, [humanLine(1)]);
  for (const { place: _, ...session } of CONTAINERS) api.addSession(session, [humanLine(2)]);

  await signIn(page, "/");
  for (const session of CONTAINERS) await expect(page.locator(`a[href="${urlOf(session)}"]`).first()).toBeVisible();
  await expect(page.getByText(PC.name)).toHaveCount(0);

  await page.goto(urlOf(PC));
  await expect(page.getByRole("main")).toContainText("見つからないか、見る権限がありません");
  await expect(page.getByText("発言 1")).toHaveCount(0);
});

for (const { place, ...session } of CONTAINERS) {
  test(`${place}の会話を読み、問いに答え、文を送れる`, async ({ page }) => {
    const api = await serveLocalApi(page);
    api.addMachine(MACHINE, "acme-pc");
    api.addSession({ ...session, open_questions: [QUESTION] }, [humanLine(1), asked]);
    await signIn(page, urlOf(session));
    await expect(page.getByRole("main")).toContainText("発言 1");

    const card = page.locator(".nd-question-card");
    await card.getByRole("radio", { name: "古い順" }).check();
    await card.getByRole("button", { name: "回答を送信" }).click();
    const to = { container_id: session.container_id, session_id: session.session_id };
    await expect.poll(() => api.deliver(MACHINE)).toEqual([expect.objectContaining({ ...to, question_id: QUESTION, answers: ["古い順"] })]);

    await page.locator(".nd-composer textarea").fill("続けてください");
    await page.locator(".nd-composer textarea").press("Enter");
    await expect.poll(() => api.deliver(MACHINE)).toEqual([expect.objectContaining({ ...to, question_id: null, answers: ["続けてください"] })]);
  });
}
