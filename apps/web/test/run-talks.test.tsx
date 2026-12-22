import type { QueueTalk, SessionQueue } from "@nd-factory/contracts/rows/local";
import { afterEach, describe, expect, it } from "vitest";
import type { RouteClient } from "../src/app/operations.ts";
import { RunTalkBody, RunTalkRows } from "../src/screens/local/run-talks.tsx";
import { NOW, render, unmountAll } from "./support/render.tsx";

// NOTE: 現状固定（#1728 のリファクタリングの前に、実行の会話の行と履歴の見出しの、工程・始めた時刻・終わったかの描き方を今の出力で固定する）。根拠は仕様でなく今の出力

afterEach(unmountAll);

const TALK = "0b6c1f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
const talkOf = (over: Partial<QueueTalk> = {}): QueueTalk => ({
  form: "secretary",
  session: TALK,
  steps: ["design", "build"],
  started_at: new Date(NOW - 30 * 60_000).toISOString(),
  ended_at: null,
  keep_until: null,
  transcript: true,
  fallback: null,
  ...over,
});
// 履歴は読み終わらない（見出しだけを見る）
const client = { call: () => new Promise(() => undefined) } as unknown as RouteClient<"R17">;
const queueOf = (talk: QueueTalk) => ({ runs: [], talks: [talk] }) as unknown as SessionQueue;
const PLACE = { machine_id: "mch_00000000-0000-4000-8000-000000000001", session_id: "ses-1" };

const rowMeta = (talk: QueueTalk) => render(<RunTalkRows talks={[talk]} steps={[]} repo="web" issue={7} search="" />).host.querySelector(".nd-local-meta")?.innerHTML;
const bodyOf = (talk: QueueTalk) => render(<RunTalkBody client={client} place={PLACE} queue={queueOf(talk)} talk={TALK} search="" halted={false} nowMs={NOW} />).host.querySelector('[data-part="run-talk"]')?.innerHTML;
const ENDED = talkOf({ steps: [], ended_at: new Date(NOW).toISOString(), form: "resume" });

describe("実行の会話の様子の描き方（現状固定）", () => {
  it("続いている会話の行", () => {
    expect(rowMeta(talkOf())).toMatchInlineSnapshot(`"<span>常駐の会話</span><span>工程: design・build</span><span class="nd-note"><time datetime="2026-01-02T23:30:00.000Z">30 分前</time></span><span class="nd-note">続いている</span>"`);
  });

  it("続いている会話の履歴の見出し", () => {
    expect(bodyOf(talkOf())).toMatchInlineSnapshot(
      `"<p><a href="/?panel=queue" data-discover="true">戻る</a></p><h3>常駐の会話</h3><p class="nd-local-meta"><span>工程: design・build</span><span class="nd-note"><time datetime="2026-01-02T23:30:00.000Z">30 分前</time></span><span class="nd-note">続いている</span></p><p class="nd-note" data-part="talk-readonly">この会話は読むだけです。指示はセッションの会話で頼んでください</p><p class="nd-note" role="status" data-part="talk-reason" data-reason="loading">会話を読み込んでいます</p>"`,
    );
  });

  it("終わった・工程の無い会話の行", () => {
    expect(rowMeta(ENDED)).toMatchInlineSnapshot(`"<span>続ける会話</span><span class="nd-note"><time datetime="2026-01-02T23:30:00.000Z">30 分前</time></span><span class="nd-note">終了</span>"`);
  });

  it("終わった・工程の無い会話の履歴の見出し", () => {
    expect(bodyOf(ENDED)).toMatchInlineSnapshot(
      `"<p><a href="/?panel=queue" data-discover="true">戻る</a></p><h3>続ける会話</h3><p class="nd-local-meta"><span class="nd-note"><time datetime="2026-01-02T23:30:00.000Z">30 分前</time></span><span class="nd-note">終了</span></p><p class="nd-note" data-part="talk-readonly">この会話は読むだけです。指示はセッションの会話で頼んでください</p><p class="nd-note" role="status" data-part="talk-reason" data-reason="loading">会話を読み込んでいます</p>"`,
    );
  });
});
