// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import type { RequestBrief } from "@nd-factory/contracts/rows/decisions";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrameState } from "../src/app/operations.ts";
import { ApprovalBody, type OpenApproval } from "../src/screens/shared/approval-answer.tsx";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";
import { io } from "./support/screen-io.ts";

// 前置き（前提・課題・決めたいこと）を持つ依頼の、資料の先頭（#3879。docs/nd-factory/detail/decisions.md の「前置きを持つ依頼の先頭」）。値はどれも作り物

afterEach(unmountAll);

type Material = NonNullable<Approval["material"]>;
const SAMPLES = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((s) => s.item);
const sampleOf = (gate: Approval["gate"], relayed = false): Approval => SAMPLES.find((a) => a.gate === gate && (a.relay !== null) === relayed)!;
const withMaterial = (approval: Approval, over: Partial<Material>): Approval => ({ ...approval, material: { ...approval.material!, ...over } });

const SUBJECT = { premise: "注文は送信すると取り消せない", problem: "取り消しの電話が月に 40 件ある", to_decide: "取り消しを作り始めてよいか" } as const;
// 計画が組む承認の行は、NDF の ID を持たない
const ROW_BRIEF: RequestBrief = { ...SUBJECT, asks_for: "approval", target: { title: "取り消しの設計", version: "ab12cd3", url: "https://github.com/acme/api/pull/42" } };
const BRIEF: RequestBrief = { ...ROW_BRIEF, asks_for: "choice", short_id: "0123abcd" };
const briefed = (gate: Approval["gate"], over: Partial<RequestBrief> = {}): Approval => withMaterial(sampleOf(gate), { brief: { ...BRIEF, ...over } });
const QUESTION = briefed("ask");
const REQUEST = briefed("ask", { asks_for: "approval" });
const VERIFY = briefed("verify", { asks_for: "work" });
const ROW = withMaterial(sampleOf("design"), { brief: ROW_BRIEF });

const DECISION = { submit: () => {}, locked: false, note: null, left: null, recheck: () => {}, startAnew: () => {}, sends: [], pending: null, withdraw: () => {} };
const FRAME: FrameState = { projectNames: new Map(), projectTeams: new Map(), teams: [], role: () => "unknown" };
const show = (approval: Approval): HTMLElement => {
  const open = { read: { kind: "rows", failedAt: null }, approval: { ...approval, can_answer: true, cannot_answer_reason: null }, decision: DECISION, twins: 0, loadImage: () => new Promise(() => {}) } as unknown as OpenApproval;
  return render(<ApprovalBody open={open} io={io} frame={FRAME} />).host;
};

const outlineOf = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="outline"]')!;
const headingsOf = (host: HTMLElement) => [...outlineOf(host).querySelectorAll("h3")].map((h) => h.textContent);
const sectionOf = (host: HTMLElement, name: string) => outlineOf(host).querySelector(`[data-outline="${name}"]`)?.textContent ?? "";
const factsOf = (host: HTMLElement) => [...host.querySelectorAll('[data-part="head-facts"] dl > div')].map((row) => [row.querySelector("dt")!.textContent, row.querySelector("dd")!.textContent]);
const countOf = (host: HTMLElement, text: string) => outlineOf(host).textContent!.split(text).length - 1;

const HEADINGS = ["前提", "課題", "決めたいこと", "推す回答と理由", "選ぶとどうなるか", "分かったこと・資料"];

describe("前置きを持つ依頼の先頭", () => {
  it.each([
    ["質問", QUESTION],
    ["承認の依頼", REQUEST],
    ["検証依頼", VERIFY],
    ["計画が組む承認の行", ROW],
  ])("%s の見出しと順が同じで、前提・課題・決めたいことの文がその見出しに出る", (_name, approval) => {
    const host = show(approval);
    expect(headingsOf(host)).toEqual(HEADINGS);
    expect([sectionOf(host, "premise"), sectionOf(host, "problem"), sectionOf(host, "decide")]).toEqual([`前提${SUBJECT.premise}`, `課題${SUBJECT.problem}`, `決めたいこと${SUBJECT.to_decide}`]);
  });

  it("取り次ぎの資料は、資料が持つ前提・課題・決めたいこと・対象を同じ見出しと順で出す", () => {
    const relayed = sampleOf("ask", true);
    const host = show({ ...withMaterial(relayed, { brief: { ...BRIEF, premise: "元の前提" } }), relay: { ...relayed.relay!, ...SUBJECT, target: { title: "まとめ直した対象", version: "v2" } } });
    expect(headingsOf(host)).toEqual(HEADINGS);
    expect(sectionOf(host, "premise")).toBe(`前提${SUBJECT.premise}`);
    expect(factsOf(host).slice(1, 3)).toEqual([["対象", "まとめ直した対象"], ["対象の版", "v2"]]);
  });

  const { ref, title, version } = VERIFY.material!.verify!.target;
  it.each([
    ["質問", QUESTION, [["頼んでいること", "選択"], ["対象", "取り消しの設計"], ["対象の版", "ab12cd3"], ["依頼の ID", "0123abcd"]]],
    ["承認の依頼", REQUEST, [["頼んでいること", "承認"], ["対象", "取り消しの設計"], ["対象の版", "ab12cd3"], ["依頼の ID", "0123abcd"]]],
    ["検証依頼", VERIFY, [["頼んでいること", "作業（操作して確認する）"], ["対象", `${ref} ${title}`], ["対象の版", version], ["依頼の ID", "0123abcd"]]],
    ["計画が組む承認の行（NDF の ID を持たない）", ROW, [["頼んでいること", "承認"], ["対象", "取り消しの設計"], ["対象の版", "ab12cd3"]]],
  ])("%s の小さな欄に、頼んでいること・対象・対象の版・依頼の ID をこの順で出す", (_name, approval, facts) => {
    expect(factsOf(show(approval))).toEqual(facts);
  });

  it("小さな欄は題のすぐ下、並びより前に置く", () => {
    const parts = [...outlineOf(show(QUESTION)).querySelectorAll('h2, [data-part="head-facts"], [data-outline="premise"]')];
    expect(parts.map((part) => part.getAttribute("data-part") ?? part.getAttribute("data-outline") ?? part.textContent)).toEqual([QUESTION.title, "head-facts", "premise"]);
  });

  it("推す回答の無い検証依頼は、推さない理由を書く", () => {
    expect(sectionOf(show(VERIFY), "recommendation")).toContain("推す回答はありません。操作して見たとおりに回答してください");
  });

  it("短い ID を押すと写せる", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const host = show(QUESTION);
    await act(async () => click(buttonNamed(host, "0123abcd")));
    expect(writeText).toHaveBeenCalledWith("0123abcd");
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("短い ID の無い質問では、今の 32 字の ID を出す", () => {
    expect(factsOf(show(withMaterial(QUESTION, { brief: ROW_BRIEF }))).at(-1)).toEqual(["依頼の ID", QUESTION.material!.ask!.question_id]);
  });

  it("NDF が分かったことと検証依頼の目的へ写した前置きの行は、繰り返さない", () => {
    const copied = [`前提: ${SUBJECT.premise}`, `課題: ${SUBJECT.problem}`, "頼んでいること: 選択", "依頼の ID: 0123abcd"];
    const asked = show(withMaterial(QUESTION, { ask: { ...QUESTION.material!.ask!, blocked: SUBJECT.problem, findings: [...copied, "対象は 3 件", "対象: 写しでない行"] } }));
    expect([countOf(asked, SUBJECT.premise), countOf(asked, SUBJECT.problem)]).toEqual([1, 1]);
    expect(sectionOf(asked, "findings")).toMatch(/対象は 3 件.*対象: 写しでない行/);
    const verify = VERIFY.material!.verify!;
    const checked = show(withMaterial(VERIFY, { verify: { ...verify, purpose: copied.join("\n") } }));
    expect(countOf(checked, SUBJECT.premise)).toBe(1);
    expect(sectionOf(checked, "findings")).toContain(verify.why_you);
  });
});

describe("背景と、直後に起きること", () => {
  it("背景は前提の中に、直後に起きることは選ぶとどうなるかの中に出す", () => {
    const host = show(briefed("ask", { asks_for: "approval", background: "先月から検討している", happens_next: "控えを取り始める" }));
    expect(sectionOf(host, "premise")).toContain("先月から検討している");
    expect(sectionOf(host, "options")).toContain("承認した直後: 控えを取り始める");
  });

  it("前提か選択肢の説明と同じ内容は、1 回だけ出す", () => {
    const { label, changes } = QUESTION.material!.ask!.options[0]!;
    const host = show(briefed("ask", { background: SUBJECT.premise, happens_next: `${label}: ${changes}` }));
    expect(countOf(host, SUBJECT.premise)).toBe(1);
    expect(host.querySelector('[data-part="happens-next"]')).toBeNull();
  });

  it("背景と直後に起きることが同じ内容なら、1 回だけ出す", () => {
    expect(countOf(show(briefed("ask", { background: "同じ内容の文", happens_next: "同じ内容の文" })), "同じ内容の文")).toBe(1);
  });
});

describe("直した経緯と、もう一度承認を求めた理由", () => {
  it("直した経緯を、小さな欄より後、前提より前に出す。最新だけを開き、前の直しは畳む", () => {
    const revisions = [
      { at: "2026-01-01T00:00:00.000Z", reason: "選択肢を足した", fields: ["options"] },
      { at: "2026-01-02T00:00:00.000Z", reason: "件数を数え直した", fields: ["problem"] },
    ];
    const host = show(briefed("ask", { revisions }));
    expect(headingsOf(host)).toEqual(["直した経緯", ...HEADINGS]);
    const part = host.querySelector('[data-part="revisions"]')!;
    expect(host.querySelector('[data-part="head-facts"]')!.compareDocumentPosition(part)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(part.querySelector(":scope > p:not(.nd-note)")!.textContent).toMatch(/件数を数え直した.*変わった項目: 課題/);
    expect(part.querySelector("details")!.textContent).toContain("選択肢を足した");
  });

  it("もう一度承認を求めた理由を、小さな欄より後、前提より前に出す", () => {
    const host = show(withMaterial(ROW, { merge: { ...sampleOf("merge").material!.merge!, reask: "取り消せる期間を変えた" } }));
    expect(headingsOf(host)).toEqual(["もう一度承認を求めた理由", ...HEADINGS]);
    expect(host.querySelector('[data-part="head-facts"]')!.compareDocumentPosition(host.querySelector('[data-part="reask"]')!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });
});

describe("前提・課題・決めたいことを持たない依頼", () => {
  // 前の版の NDF も、背景・対象・直後に起きることは持つ
  const OLD: RequestBrief = { asks_for: "choice", target: { title: "前の版の対象" }, background: "前の版の背景", happens_next: "前の版の直後" };

  it.each(["ask", "verify", "design", "requirement", "merge", "release"] as const)("%s は、今の見出しのまま出て答えられる。前提と課題の見出しも小さな欄も出ない", (gate) => {
    const plain = show(sampleOf(gate));
    const headings = headingsOf(plain);
    expect(headings[0]).toBe("決めること");
    expect(headings.filter((heading) => heading !== "推す回答と理由" && heading !== "選ぶとどうなるか" && HEADINGS.includes(heading!))).toEqual([]);
    expect(plain.querySelector('[data-part="head-facts"]')).toBeNull();
    expect(plain.querySelector(".nd-approval-foot button")).not.toBeNull();
    // 前の版の前置きだけを持つ依頼も、見出しと文が変わらない
    expect(show(withMaterial(sampleOf(gate), { brief: OLD })).textContent).toBe(plain.textContent);
  });

  it("前の版の質問は、5 つの見出しと 32 字の ID のまま出て答えられる", () => {
    const host = show(sampleOf("ask"));
    expect(headingsOf(host)).toEqual(["決めること", "推す回答と理由", "要点", "選ぶとどうなるか", "読む資料"]);
    expect(buttonNamed(host, sampleOf("ask").material!.ask!.question_id)).toBeDefined();
    expect(buttonNamed(host, "回答する")).toBeDefined();
  });

  it("取り次ぎの資料が持たなければ、元の依頼が前置きを持っていても今の並びのまま出て答えられる", () => {
    const relayed = sampleOf("ask", true);
    const host = show(withMaterial(relayed, { brief: BRIEF }));
    expect(host.textContent).toBe(show(relayed).textContent);
    expect(headingsOf(host)[0]).toBe("決めること");
    expect(buttonNamed(host, "回答する")).toBeDefined();
  });
});
