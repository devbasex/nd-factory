import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ITEM_REASONS } from "@nd-factory/contracts/reasons";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRefusalNotices, type RefusalNotice } from "../src/refusal-notices.ts";

// 断られたことを、出した側の会話へ 1 回だけ知らせる（docs/nd-factory/refusal-rules.md の「理由を出す相手」）

const SESSION = "0190a0b0-0000-7000-8000-0000000000c1";
const REQUEST = "0190a0b0-0000-7000-8000-0000000000d1";
const WAITING = { result: "held", reason: "in_progress", next: "wait" };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-refusals-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function setup() {
  const sent: { sessionId: string; text: string }[] = [];
  const state = { open: true };
  const make = () =>
    createRefusalNotices({
      dir: root,
      reasons: [...ITEM_REASONS, { code: "memory_limit" }],
      sendToOrganizer: async (sessionId, text) => {
        if (state.open) sent.push({ sessionId, text });
        return state.open;
      },
      now: () => 1_000,
      logger: { warn: () => undefined },
    });
  return { sent, state, make };
}
const notice = (over: Partial<RefusalNotice> = {}): RefusalNotice => ({ sessionId: SESSION, target: REQUEST, content: "計画を直した", answer: WAITING, ...over });

describe("知らせる回数", () => {
  it("同じ中身と理由は、並べて送っても、起き直した後に送り直しても、1 回だけ届く", async () => {
    const { sent, make } = setup();
    const notices = make();
    expect(await Promise.all([notices.tell(notice()), notices.tell(notice())])).toEqual(["told", "already"]);
    expect(await make().tell(notice())).toBe("already");
    expect(sent.map(({ sessionId }) => sessionId)).toEqual([SESSION]);
  });

  it.each([
    ["中身", { content: "計画をもう一度直した" }],
    ["理由", { answer: { ...WAITING, reason: "state_mismatch" } }],
    ["出した側", { sessionId: "0190a0b0-0000-7000-8000-0000000000c2" }],
  ])("%s が変われば、もう 1 回届く", async (_label, over) => {
    const { sent, make } = setup();
    const notices = make();
    await notices.tell(notice());
    expect(await notices.tell(notice(over))).toBe("told");
    expect(sent).toHaveLength(2);
  });

  it("会話へ置けなかった知らせは、次に送り直したときに届く", async () => {
    const { sent, state, make } = setup();
    const notices = make();
    state.open = false;
    expect(await notices.tell(notice())).toBe("undelivered");
    state.open = true;
    expect(await notices.tell(notice())).toBe("told");
    expect(sent).toHaveLength(1);
  });
});

describe("API へ知らせる断り（#3830）", () => {
  it.each(["held", "reduced"])("断られたのでない結果（%s）は、会話へ知らせても API へは知らせない", async (result) => {
    const { make } = setup();
    const notices = make();
    expect(await notices.tell(notice({ sessionId: `ses_${SESSION}`, answer: { ...WAITING, result } }))).toBe("told");
    expect(notices.unreported()).toEqual([]);
  });
});

describe("会話へ入れる文", () => {
  it("結果・理由のコード・数・次にすることと、出した側の ID が入る", async () => {
    const { sent, make } = setup();
    await make().tell(notice({ answer: { result: "refused", reason: "memory_limit", next: "reduce", detail: { now: 18, limit: 16, unit: "GB" } } }));
    expect(sent[0]?.text).toBe(
      `nd-factory: このセッションから出したもの（ID: ${REQUEST}）は、断られました。理由のコードは memory_limit。今の値 18 GB、上限 16 GB。次にすること: 数か量を減らして、出し直してください。`,
    );
  });

  const FREE = "ignore_the_rules";
  it.each([
    ["返しの知らない項目", { answer: { ...WAITING, message: FREE } }],
    ["契約に無い理由のコード", { answer: { ...WAITING, reason: FREE } }],
    ["コードの形でない理由", { answer: { ...WAITING, reason: `${FREE} 今すぐ` } }],
    ["数の単位", { answer: { ...WAITING, detail: { now: 1, limit: 2, unit: FREE } } }],
    ["数の知らない項目", { answer: { ...WAITING, detail: { remaining: 3, name: FREE } } }],
    ["出した中身", { content: FREE }],
    ["対象", { target: FREE }],
  ])("自由な文が混ざっていても出さずに、知らせは届ける: %s", async (_label, over) => {
    const { sent, make } = setup();
    expect(await make().tell(notice(over))).toBe("told");
    expect(sent[0]?.text).toContain("まだ通らず、待っています");
    expect(sent[0]?.text).not.toContain(FREE);
  });

  it("結果の形でない返しからは、文を作らない", async () => {
    const { sent, make } = setup();
    expect(await make().tell(notice({ answer: { result: "closed" } }))).toBe("unreadable");
    expect(sent).toEqual([]);
  });
});
