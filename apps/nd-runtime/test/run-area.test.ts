import { describe, expect, it } from "vitest";
import { type RunArea, stepsOf } from "../src/run/area.ts";
import { DUE_KINDS } from "../src/schedule.ts";

// 領域を足すときの誤りを、起動のときに止める（#1915）

const step = async () => ({});
const all = (kinds: Iterable<string>): RunArea => ({ steps: Object.fromEntries([...kinds].map((kind) => [kind, step])) });

describe("run の領域の手順の表", () => {
  it("領域ごとの手順を 1 つにまとめる", () => {
    const [first, ...rest] = DUE_KINDS;
    expect(Object.keys(stepsOf([all([first!]), {}, all(rest)])).sort()).toEqual([...DUE_KINDS].sort());
  });

  it("2 つの領域が同じ種類を送るなら止める", () => {
    expect(() => stepsOf([all(DUE_KINDS), all(["inputs"])])).toThrow("同じ種類を送る領域が 2 つある");
  });

  it("送る順にある種類の手順が無ければ、その種類を示して止める", () => {
    expect(() => stepsOf([all([...DUE_KINDS].filter((kind) => kind !== "secret_scans"))])).toThrow("送る手順の無い種類: secret_scans");
  });
});
