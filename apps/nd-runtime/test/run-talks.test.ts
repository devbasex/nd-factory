import { describe, expect, it } from "vitest";
import { createRunTalkSender } from "../src/run-talks.ts";

// 開いた実行の会話の会話ログを送る部品（#1458）

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const TALK = "0b6c1f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";

const setup = (bodies: Readonly<Record<number, string>>, path: string | null = "-work/x.jsonl", missing: "gone" | "outside" | null = null) => {
  const clock = { ms: 0 };
  const reads: { sessionId: string; path: string; offset: number }[] = [];
  const outside: string[] = [];
  const sender = createRunTalkSender({
    pathOf: (sessionId, talk) => (sessionId === SES && talk === TALK ? path : null),
    read: async (sessionId, p, offset) => {
      reads.push({ sessionId, path: p, offset });
      return { body: new TextEncoder().encode(bodies[offset] ?? ""), missing };
    },
    outside: (sessionId, talk) => outside.push(`${sessionId}/${talk}`),
    now: () => clock.ms,
  });
  return { clock, reads, outside, sender };
};

describe("実行の会話の会話ログを送る", () => {
  it("開いた会話の、サーバーが次に受ける位置からのチャンクを読み、受けたらすぐ続きを読む", async () => {
    const { reads, sender } = setup({ 0: "a\n", 2: "bc\n" });
    expect(sender.due()).toBe(false);
    sender.accept({ session_id: SES, talk: TALK, offset: 0 });
    expect(sender.due()).toBe(true);
    const first = await sender.next();
    expect(first).toMatchObject({ session_id: SES, talk: TALK, offset: 0, length: 2, body: Buffer.from("a\n").toString("base64") });
    expect(first?.sha256).toMatch(/^[0-9a-f]{64}$/);
    sender.sent({ result: "stored", next_offset: 2, request_interval_seconds: 2 });
    expect(sender.due()).toBe(true);
    expect(await sender.next()).toMatchObject({ offset: 2, length: 3 });
    expect(reads.map((r) => [r.path, r.offset])).toEqual([
      ["-work/x.jsonl", 0],
      ["-work/x.jsonl", 2],
    ]);
  });

  it("増えていなければ送らず、2 秒たってから読み直す", async () => {
    const { clock, sender } = setup({});
    sender.accept({ session_id: SES, talk: TALK, offset: 5 });
    expect(await sender.next()).toBeNull();
    expect(sender.due()).toBe(false);
    clock.ms += 2_000;
    expect(sender.due()).toBe(true);
  });

  it("閉じた会話と、応答に載らなくなった会話は読み続けない", async () => {
    const { sender } = setup({ 0: "a\n" });
    sender.accept({ session_id: SES, talk: TALK, offset: 0 });
    await sender.next();
    sender.sent({ result: "closed", next_offset: 0, request_interval_seconds: 2 });
    expect(sender.due()).toBe(false);
    sender.accept({ session_id: SES, talk: TALK, offset: 0 });
    sender.accept(undefined);
    expect(sender.due()).toBe(false);
  });

  it("会話ログのパスをまだ知らない会話は読まない", async () => {
    const { reads, sender } = setup({ 0: "a\n" }, null);
    sender.accept({ session_id: SES, talk: TALK, offset: 0 });
    expect(await sender.next()).toBeNull();
    expect(reads).toEqual([]);
  });

  it("収集コンテナが置き場の外と見た会話は、要約に印を付けるよう知らせる", async () => {
    const { outside, sender } = setup({}, "-work/x.jsonl", "outside");
    sender.accept({ session_id: SES, talk: TALK, offset: 0 });
    expect(await sender.next()).toBeNull();
    expect(outside).toEqual([`${SES}/${TALK}`]);
  });
});
