import { describe, expect, it } from "vitest";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { checkFields } from "../src/screens/shared/form.ts";
import { type Relay, valuesOf } from "../src/screens/shared/relay-material.tsx";

// 取り次ぎの資料の選択肢と記述から作る、答えの入力（#1489）。質問への回答は、選んだ選択肢が当たる元の質問の選択肢の名前を option に、人の記述だけを reason に入れる

type Option = Relay["options"][number];
const ask = (labels: string[]): Pick<Approval, "gate" | "material"> =>
  ({ gate: "ask", material: { ask: { options: labels.map((label) => ({ label, changes: "x", compare: [], sample: null })) } } }) as unknown as Pick<Approval, "gate" | "material">;
const ASKED = ask(["承認する", "変更要求", "作らない"]);
const gate = (g: Approval["gate"]): Pick<Approval, "gate" | "material"> => ({ gate: g, material: null }) as unknown as Pick<Approval, "gate" | "material">;
const opt = (label: string, over: Partial<Option> = {}): Option => ({ label, description: "説明", ...over });

/** 答えの入力が、答えの操作の入力欄の形に合うか */
const fits = (values: Record<string, unknown>): boolean => checkFields("approvals.answer", values).ok;

describe("取り次ぎの資料で答えるときの入力", () => {
  it("「承認する」を選び記述を空にした質問の回答は、option だけを持ち記述を持たない", () => {
    const values = valuesOf(ASKED, opt("承認する", { option: "承認する" }), "  ");
    expect(values).toEqual({ answer: "reply", option: "承認する" });
    expect(fits(values)).toBe(true);
  });

  it("名前が元と違う選択肢は、当たる先の名前を option に、人の記述だけを reason に入れる", () => {
    const values = valuesOf(ASKED, opt("直してから", { option: "変更要求" }), " 見出しを直す ");
    expect(values).toEqual({ answer: "reply", option: "変更要求", reason: "見出しを直す" });
    expect(fits(values)).toBe(true);
  });

  it("前の版が作った、当たる先の無い資料でも、名前が元の選択肢と同じなら option で渡る", () => {
    expect(valuesOf(ASKED, opt("承認する"), "")).toEqual({ answer: "reply", option: "承認する" });
  });

  it("当たる先が元の選択肢に無い前の版の資料だけ、選択肢と記述を 1 つの文にする", () => {
    expect(valuesOf(ASKED, opt("直してから"), "見出しを直す")).toEqual({ answer: "reply", reason: "直してから\n見出しを直す" });
  });

  it("承認と検証依頼の回答は、今までどおり選択肢の語で答える", () => {
    expect(valuesOf(gate("design"), opt("承認する", { word: "approved" }), "よい")).toEqual({ answer: "approved" });
    expect(valuesOf(gate("merge"), opt("直す", { word: "request_changes" }), "見出し")).toEqual({ answer: "request_changes", reason: "直す\n見出し" });
    expect(valuesOf(gate("release"), opt("直す", { word: "request_changes" }), "")).toEqual({ answer: "request_changes", reason: "直す" });
    expect(valuesOf(gate("verify"), opt("期待どおり", { word: "as_expected" }), "")).toEqual({ answer: "as_expected" });
    expect(valuesOf(gate("verify"), opt("期待どおり", { word: "as_expected" }), "速い")).toEqual({ answer: "as_expected", reason: "速い" });
    expect(valuesOf(gate("verify"), opt("後で", { word: "cannot" }), "")).toEqual({ answer: "cannot", reason: "後で" });
  });
});
