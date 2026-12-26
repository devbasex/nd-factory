import type { QueueTalk, SessionQueue } from "@nd-factory/contracts/rows/local";
import { afterEach, describe, expect, it } from "vitest";
import type { RouteClient } from "../src/app/operations.ts";
import { JudgeTalksCard, RunTalkBody, RunTalkRows } from "../src/screens/local/run-talks.tsx";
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

describe("実行の会話を読めない理由（#1458）", () => {
  const rows = (talks: QueueTalk[] | null, steps: string[] = []) => render(<RunTalkRows talks={talks} steps={steps} repo="web" issue={7} search="" />).host;

  it("会話の対応を返さない NDF のバージョンでは、そう出す", () => {
    expect(rows(null).querySelector('[data-part="talk-reason"]')?.textContent).toContain("このバージョンの NDF は会話の履歴を返しません");
  });

  it("会話を残さない形で呼んだ工程だけを、行の下に添える", () => {
    const fresh = rows([talkOf({ steps: ["design"] })], ["design", "build"]).querySelector('[data-part="talk-fresh"]')?.textContent;
    expect(fresh).toContain("会話を残さない形で呼んだ");
    expect(fresh).toContain("build");
    expect(fresh).not.toContain("design");
  });

  it.each<[string, Partial<QueueTalk>, string, string]>([
    ["残す期間を過ぎて消えた会話", { transcript: false, keep_until: new Date(NOW - 6 * 86_400_000).toISOString() }, "gone", "消えました"],
    ["置き場の外の会話", { outside: true }, "outside", "決まった収集元の外"],
  ])("%s は、その理由を出す", (_name, over, reason, text) => {
    const host = render(<RunTalkBody client={client} place={PLACE} queue={queueOf(talkOf(over))} talk={TALK} search="" halted={false} nowMs={NOW} />).host;
    const shown = host.querySelector<HTMLElement>('[data-part="talk-reason"]')!;
    expect([shown.dataset["reason"], shown.textContent]).toEqual([reason, expect.stringContaining(text)]);
  });
});

describe("計画の判断の会話のカード（#1458）", () => {
  it("閉じて始まり、見出しに件数を出し、会話を開くリンクは Issue の実行を指さない", () => {
    const card = render(<JudgeTalksCard talks={[talkOf({ steps: ["judge"] })]} search="?panel=queue" />).host.querySelector('[data-card="judge-talks"]')!;
    expect(card.querySelector("details")!.open).toBe(false);
    expect(card.querySelector("summary")!.textContent).toContain("計画の判断の会話 1");
    expect(card.querySelector('[data-part="talk-open"]')!.getAttribute("href")).toBe(`/?panel=talk&talk=${TALK}`);
  });

  it("会話が無ければ出さない", () => {
    expect(render(<JudgeTalksCard talks={[]} search="" />).host.querySelector("section")).toBeNull();
  });
});
