import type { ReasonDef } from "@nd-factory/contracts/reasons";
import { refusal, type RefusalCause } from "@nd-factory/contracts/refusal";
import { describe, expect, it } from "vitest";
import { checkRequest, refusalReply } from "../../src/modules/machines/refusals.ts";

// 断った・待たせた・減らした結果の返し方（docs/nd-factory/refusal-rules.md の「理由を出す相手」）

const NEW = { runtime_version: "2026.1230.0", runtime_features: ["approval_refusals"] };
const OLD = { runtime_version: "2026.1229.0", runtime_features: ["pause"] };
const legacyOf = ({ reason }: { reason: string }) => ({ status: 409, reason });

const reasonOf = <G extends ReasonDef["ground"]>(code: string, ground: G): ReasonDef & { ground: G } => ({ code, status: 409, when: "always", ground });
const MEMORY: RefusalCause = { result: "refused", reason: reasonOf("memory_limit", "capacity"), next: "reduce", detail: { now: 18, limit: 16, unit: "GB" } };
const OFFLINE: RefusalCause = { result: "held", reason: reasonOf("machine_offline", "wait"), next: "wait" };
const CUT: RefusalCause = { result: "reduced", reason: reasonOf("too_many_items", "capacity"), next: "none", detail: { remaining: 3 } };

const OWNER = "owner";
const check = (row: { owner: string } | null, judged: RefusalCause | "closed" | null) => checkRequest({ read: async () => row, canSee: ({ owner }) => owner === OWNER, judge: async () => judged });

describe("見る権限の無い相手への返し", () => {
  it.each([
    ["新しい形を読める版", NEW],
    ["前の版", OLD],
  ])("対象が無いときと 1 文字も違わない: %s", async (_label, runtime) => {
    const [missing, hidden, foundOut] = await Promise.all([check(null, MEMORY), check({ owner: "other" }, MEMORY), check({ owner: OWNER }, { ...MEMORY, reason: reasonOf("other_team", "visibility") })]);
    const text = (checked: typeof missing) => JSON.stringify(refusalReply(runtime, "approval_refusals", checked.answer!, legacyOf));
    expect(text(missing)).toContain("not_found");
    expect(text(hidden)).toBe(text(missing));
    expect(text(foundOut)).toBe(text(missing));
  });

  it("見る権限を確かめる前に、ほかの理由を調べない", async () => {
    const judge = async (): Promise<never> => {
      throw new Error("見る権限の無い相手の要求の理由を調べた");
    };
    expect(await checkRequest({ read: async () => ({ owner: "other" }), canSee: () => false, judge })).toMatchObject({ found: null });
  });
});

describe("版ごとの返しの形", () => {
  it.each([
    ["断った", MEMORY],
    ["待たせた", OFFLINE],
    ["減らした", CUT],
  ])("%s結果は、印のある版には新しい形で、前の版には今読める形で返る", async (_label, cause) => {
    const { answer } = await check({ owner: OWNER }, cause);
    const reply = refusalReply(NEW, "approval_refusals", answer!, legacyOf);
    expect(reply).toEqual({ ...cause, reason: cause.reason.code });
    expect(refusal.safeParse(reply).success).toBe(true);
    expect(refusalReply(OLD, "approval_refusals", answer!, legacyOf)).toEqual({ status: 409, reason: cause.reason.code });
  });

  it("別の操作の印だけを知らせる版には、今読める形で返す", async () => {
    const { answer } = await check({ owner: OWNER }, OFFLINE);
    expect(refusalReply(NEW, "refusal_result", answer!, legacyOf)).toEqual({ status: 409, reason: "machine_offline" });
  });

  it("closed は、もう終わっているものにだけ、どの版にも返る", async () => {
    const { answer } = await check({ owner: OWNER }, "closed");
    expect(refusalReply(NEW, "approval_refusals", answer!, legacyOf)).toEqual({ result: "closed" });
    expect(refusalReply(OLD, "approval_refusals", answer!, legacyOf)).toEqual({ result: "closed" });
  });

  it("通す要求には、断りの返しが無い", async () => {
    expect(await check({ owner: OWNER }, null)).toEqual({ found: { owner: OWNER }, answer: null });
  });
});
