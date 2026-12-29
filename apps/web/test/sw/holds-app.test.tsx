import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { act } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { humanLine, newWorld, pushLines, sessionRow, urlOf } from "../../e2e/support/local-server.ts";
import { button, dialog, named, on, one, textOf } from "../support/app-dom.ts";
import { until } from "../support/render.tsx";
import { closeApp, openWorld, settle } from "../support/whole-app.tsx";

// 手元の会話で失うものがある間、新しい版への切り替えを止める印（ロック）を持つこと。印がある間に切り替わらないことは、
// 判断を update.test.tsx が、タブをまたぐ本物のロックを e2e（sw-update.spec.ts）が見る

const QUESTION = { questions: [{ question: "並び順は", header: null, multiSelect: false, options: [{ label: "新しい順" }, { label: "古い順" }] }] };
const QUESTION_ID = `${localQuestionDigest(localQuestionsOf(QUESTION))}-1767000000000`;
const ASKED = JSON.stringify({
  type: "assistant",
  uuid: "a-q",
  timestamp: "2026-01-02T00:00:01.000Z",
  message: { id: "msg-q", role: "assistant", model: "example-model", content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: QUESTION }] },
});

async function openChat() {
  const world = newWorld({ session: sessionRow({ open_questions: [QUESTION_ID] }) });
  pushLines(world, [humanLine(1), ASKED]);
  await openWorld(urlOf(), world);
  await until(() => {
    expect(textOf(one("main .nd-chat-flow"))).toContain("発言 1");
    one(".nd-question-card");
  }, 50_000);
  return world;
}

const draftLocks = async () => ((await navigator.locks.query()).held ?? []).filter(({ name }) => name === "nd-draft").length;
/** 印を持つか、放すかするまで待つ */
async function holds(expected: boolean): Promise<void> {
  let held = !expected;
  await settle(() => {
    void draftLocks().then((count) => (held = count > 0));
    expect(held).toBe(expected);
  });
}

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  await openChat();
  await closeApp();
}, 60_000);
afterEach(closeApp);

describe("手元の会話の、失うものの印", () => {
  it("会話の欄に書きかけの文がある間だけ持つ", async () => {
    await openChat();
    await holds(false);
    const composer = () => one(".nd-composer textarea");
    await on(composer).fill("続けて");
    await holds(true);
    await on(composer).fill("");
    await holds(false);
  });

  it("問いに選んだ答えと、送っている答えがある間は持ち、送り終えて問いが閉じると放す", async () => {
    const world = await openChat();
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    world.replies["local_inputs.create"] = async () => (await answered, { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } });
    const card = () => one(".nd-question-card");
    await on(() => named('input[type="radio"]', /古い順/, card())).click();
    await holds(true);
    await on(() => button("回答を送信", card())).click();
    await settle(() => expect(world.calls.some((c) => c.name === "local_inputs.create")).toBe(true));
    await holds(true);
    answer();
    world.session = sessionRow();
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await holds(false);
  });

  it("検索・コマンドの箱を開いている間だけ持つ", async () => {
    await openChat();
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true })));
    await settle(() => void dialog());
    await holds(true);
    await on(() => button("閉じる", dialog())).click();
    await holds(false);
  });
});
