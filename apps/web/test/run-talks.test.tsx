import type { QueueTalk, SessionQueue } from "@nd-factory/contracts/rows/local";
import { afterEach, describe, expect, it } from "vitest";
import type { RouteClient } from "../src/app/operations.ts";
import { JudgeTalksCard, RunTalkBody, RunTalkRows } from "../src/screens/local/run-talks.tsx";
import { NOW, render, unmountAll, until } from "./support/render.tsx";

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

describe("実行の会話を読めない理由（#1458）", () => {
  const rows = (talks: QueueTalk[] | null, steps: string[] = [], rest?: number) => render(<RunTalkRows talks={talks} rest={rest} steps={steps} repo="web" issue={7} search="" />).host;

  it("会話の対応を返さない NDF のバージョンでは、そう出す", () => {
    expect(rows(null).querySelector('[data-part="talk-reason"]')?.textContent).toContain("このバージョンの NDF は会話の履歴を返しません");
  });

  it("会話を残さない形で呼んだ工程だけを、行の下に添える", () => {
    const fresh = rows([talkOf({ steps: ["design"] })], ["design", "build"]).querySelector('[data-part="talk-fresh"]')?.textContent;
    expect(fresh).toContain("会話を残さない形で呼んだ");
    expect(fresh).toContain("build");
    expect(fresh).not.toContain("design");
  });

  it("会話と工程の残りの数と全部を見る方法を出し、会話の無い工程だとは言い切らない（#3687）", () => {
    const host = rows([talkOf({ steps: ["design"], steps_rest: 2 })], ["design", "build"], 3);
    const notes = [...host.querySelectorAll('[data-part="remaining"]')].map((note) => note.textContent);
    expect(notes).toEqual([expect.stringMatching(/ほかに 2 件.*「会話を読む」/), expect.stringMatching(/ほかに 3 件.*ndf run --status 7/)]);
    expect(host.querySelector('[data-part="talk-fresh"]')).toBeNull();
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

describe("実行の会話の発言（#3337）", () => {
  const LINES = [
    { type: "user", uuid: "u-1", message: { role: "user", content: "見本の指示" } },
    { type: "assistant", uuid: "a-1", message: { id: "m-1", role: "assistant", content: [{ type: "text", text: "見本の答え" }] } },
    { type: "assistant", uuid: "a-2", message: { id: "m-2", role: "assistant", content: [{ type: "text", text: "見本の続き" }] } },
  ];
  const bytes = Buffer.from(LINES.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const item = { offset: 0, length: bytes.length, received_at: new Date(NOW).toISOString(), body: bytes.toString("base64") };
  const reading = {
    call: async (_name: string, [asked]: { cursor?: string }[]) => ({ kind: "response", result: { ok: true, results: [{ ok: true, items: asked!.cursor === undefined ? [item] : [], next_cursor: null }] } }),
  } as unknown as RouteClient<"R17">;

  it.each<[string, SessionQueue]>([
    ["Issue の実行", { runs: [{ repo: "web", issue: 7, talks: [talkOf()] }], talks: [] } as unknown as SessionQueue],
    ["計画の判断", queueOf(talkOf())],
  ])("%s の会話は、AI の発言に役の名前の行も絵も付けず、発言だけを出す", async (_name, queue) => {
    const { host } = render(<RunTalkBody client={reading} place={PLACE} queue={queue} talk={TALK} search="" halted={false} nowMs={NOW} />);
    await until(() => expect(host.textContent).toContain("見本の続き"));
    const rows = [...host.querySelectorAll('[data-part="talk-flow"] > li')];
    expect(rows.map((row) => [...row.children].map((el) => el.classList.contains("nd-unit")))).toEqual([[true], [true], [true]]);
    expect(rows.map((row) => row.querySelector(".nd-unit-body")!.textContent)).toEqual(["見本の指示", "見本の答え", "見本の続き"]);
  });
});

describe("計画の判断の会話のカード（#1458）", () => {
  it("閉じて始まり、見出しに件数を出し、会話を開くリンクは Issue の実行を指さない", () => {
    const card = render(<JudgeTalksCard talks={[talkOf({ steps: ["judge"] })]} rest={undefined} command="supervisor" search="?panel=queue" />).host.querySelector('[data-card="judge-talks"]')!;
    expect(card.querySelector("details")!.open).toBe(false);
    expect(card.querySelector("summary")!.textContent).toContain("計画の判断の会話 1");
    expect(card.querySelector('[data-part="talk-open"]')!.getAttribute("href")).toBe(`/?panel=talk&talk=${TALK}`);
  });

  it("届かなかった会話の数と全部を見る方法を出す（#3687）", () => {
    const { host } = render(<JudgeTalksCard talks={[talkOf()]} rest={4} command="supervisor" search="" />);
    expect(host.querySelector('[data-part="remaining"]')?.textContent).toMatch(/ほかに 4 件.*ndf supervisor --status/);
  });

  it("会話が無ければ出さない", () => {
    expect(render(<JudgeTalksCard talks={[]} rest={undefined} command="supervisor" search="" />).host.querySelector("section")).toBeNull();
  });
});
