import { describe, expect, it } from "vitest";
import { type ApprovalGate, type AskMaterial, isHeld, organizerMayAnswer, type RelayMaterial, relayFits, TRIAGE_WINDOW_MS, triageReasonOf } from "../src/rows/decisions.ts";
import { triageAskText } from "../src/triage.ts";

// オーガナイザーが先に捌く（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」、#1385）

const T0 = Date.parse("2026-12-19T10:00:00.000Z");
const until = new Date(T0 + TRIAGE_WINDOW_MS).toISOString();
const ask = (reversible: string | null) => ({ ask: { reversible } as AskMaterial });

describe("オーガナイザーが答えてよいか", () => {
  it.each<[ApprovalGate]>([["design"], ["merge"], ["release"], ["release_pull"], ["other"]])("設計の承認・リリースの承認・何を問うか分からない承認は答えられない: %s", (gate) => {
    expect(organizerMayAnswer(gate, null)).toBe(false);
  });

  it("戻し方の無い `ndf ask` の質問（取り返しのつかない操作）は答えられず、戻し方のある質問と検証依頼は答えられる", () => {
    expect(organizerMayAnswer("ask", ask(null))).toBe(false);
    expect(organizerMayAnswer("ask", null)).toBe(false);
    expect(organizerMayAnswer("ask", ask("設定を 1 行戻す"))).toBe(true);
    expect(organizerMayAnswer("verify", null)).toBe(true);
  });
});

describe("オーガナイザー待ちと期限", () => {
  it("期限の前だけオーガナイザー待ちで、過ぎたら timed_out として人へ出る", () => {
    const row = { triage: "organizer" as const, triage_until: until };
    expect(isHeld(row, T0)).toBe(true);
    expect(triageReasonOf(row, T0)).toBeNull();
    expect(isHeld(row, T0 + TRIAGE_WINDOW_MS)).toBe(false);
    expect(triageReasonOf(row, T0 + TRIAGE_WINDOW_MS)).toBe("timed_out");
  });

  it("人へ出した行と、欄の無い前の行は待たない", () => {
    const escalated = { triage: "human", triage_reason: "escalated" } as const;
    expect(isHeld(escalated, T0)).toBe(false);
    expect(triageReasonOf(escalated, T0)).toBe("escalated");
    expect(isHeld({}, T0)).toBe(false);
    expect(triageReasonOf({}, T0)).toBeNull();
  });
});

describe("取り次ぎの資料が区分の答えに当たるか", () => {
  const relay = (words: (RelayMaterial["options"][number]["word"] | undefined)[], recommended = "A"): Pick<RelayMaterial, "options" | "recommendation"> => ({
    options: words.map((word, i) => ({ label: String.fromCharCode(65 + i), description: "説明", ...(word === undefined ? {} : { word }) })),
    recommendation: { option: recommended, reason: "理由" },
  });

  it("質問の選択肢は語を持たず、承認は承認する・直すに、検証依頼は期待どおり・できないに当てる", () => {
    expect(relayFits("ask", relay([undefined, undefined]))).toBe(true);
    expect(relayFits("ask", relay(["approved", undefined]))).toBe(false);
    expect(relayFits("design", relay(["approved", "request_changes"]))).toBe(true);
    expect(relayFits("design", relay(["approved", undefined]))).toBe(false);
    expect(relayFits("release", relay(["approved", "as_expected"]))).toBe(false);
    expect(relayFits("verify", relay(["as_expected", "cannot"]))).toBe(true);
  });

  it("推す選択肢は選択肢のどれかで、名前は重ならない", () => {
    expect(relayFits("ask", relay([undefined, undefined], "Z"))).toBe(false);
    expect(relayFits("ask", { options: [{ label: "A", description: "x" }, { label: "A", description: "y" }], recommendation: { option: "A", reason: "r" } })).toBe(false);
  });
});

describe("オーガナイザーの会話へ頼む文", () => {
  const base = { issuer: "worker" as const, gate: "ask" as const, title: "有料の検証環境を足すか", repository: "acme/web", issue: "acme/web#12", digest: "a".repeat(64), until, answerable: true, withdrawable: true };

  it("出した者・内容・期限と、決まったコマンドの 3 つを書く", () => {
    const text = triageAskText(base);
    expect(text).toContain("ワーカー（ndf run）");
    expect(text).toContain("有料の検証環境を足すか（acme/web#12・区分 ask）");
    expect(text).toContain(until);
    expect(text).toContain(`nd-approvals answer ${"a".repeat(64)} --word`);
    expect(text).toContain(`nd-approvals escalate ${"a".repeat(64)} --file`);
    expect(text).toContain(`nd-approvals withdraw ${"a".repeat(64)} --reason`);
  });

  it("答えられない依頼には答えるコマンドを書かず、取り下げられない依頼には取り下げるコマンドを書かない", () => {
    const text = triageAskText({ ...base, issuer: "referee", gate: "design", answerable: false, withdrawable: false });
    expect(text).toContain("レフェリー（ndf supervisor）");
    expect(text).not.toContain("nd-approvals answer");
    expect(text).not.toContain("nd-approvals withdraw");
    expect(text).toContain("nd-approvals escalate");
  });
});
