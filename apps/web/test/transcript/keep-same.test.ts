import { describe, expect, it } from "vitest";
import { keepSame } from "../../src/transcript/keep-same.ts";
import type { DisplayUnit } from "../../src/transcript/types.ts";

// Worker から届き直した単位のうち、中身の変わらないものは前の値を使い、フロントが描き直さないようにする（#1144）

const human = (key: string, text: string): DisplayUnit => ({ kind: "human", key, at: null, text, images: [], source: { lines: [] } });
// Worker の返事は structured clone で毎回作り直される
const cloned = (units: readonly DisplayUnit[]): DisplayUnit[] => structuredClone(units) as DisplayUnit[];

describe("keepSame", () => {
  it("中身が同じ単位は前の値を使い、末尾に足された単位と中身の変わった単位は新しい値を使う", () => {
    const before = [human("a", "発言 1"), human("b", "発言 2")];
    const next = [...cloned(before), human("c", "発言 3")];
    next[1] = human("b", "発言 2 の続き");
    const kept = keepSame(before, next);
    expect(kept[0]).toBe(before[0]);
    expect(kept[1]).toBe(next[1]);
    expect(kept[2]).toBe(next[2]);
    expect(kept).toEqual(next);
  });

  it("どの単位も変わらなければ、前の並びをそのまま返す", () => {
    const before = [human("a", "発言 1"), human("b", "発言 2")];
    expect(keepSame(before, cloned(before))).toBe(before);
  });

  it("前の分を足したときも、同じ鍵の単位は前の値を使う", () => {
    const before = [human("b", "発言 2")];
    const kept = keepSame(before, [human("a", "発言 1"), ...cloned(before)]);
    expect(kept.map((unit) => unit.key)).toEqual(["a", "b"]);
    expect(kept[1]).toBe(before[0]);
  });
});
