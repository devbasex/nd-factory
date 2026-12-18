import { describe, expect, it } from "vitest";
import { groupRisks } from "../src/screens/shared/risk-groups.ts";

// 未検証のリスクの並びを、同じ文ごとにまとめる（#1148）。NDF は含む PR ごとに「#<番号>: <文>」の行を出す

describe("同じ文の未検証のリスクをまとめる", () => {
  it("番号だけが違う行を 1 つにまとめて件数を持ち、ほかの文の行はそのまま並べる", () => {
    const missing = "ndf run の記録が無いので、検証環境で確かめたかが分からない";
    const lines = [`#497: ${missing}`, "#36: 検証環境のデプロイの記録が無い", `#498: ${missing}`, "#36 の満たしていない受け入れ条件: 速さ", `#499: ${missing}`];
    expect(groupRisks(lines)).toEqual([
      { text: missing, lines: [`#497: ${missing}`, `#498: ${missing}`, `#499: ${missing}`] },
      { text: "検証環境のデプロイの記録が無い", lines: ["#36: 検証環境のデプロイの記録が無い"] },
      { text: "#36 の満たしていない受け入れ条件: 速さ", lines: ["#36 の満たしていない受け入れ条件: 速さ"] },
    ]);
  });

  it("番号の無い行は、同じ文どうしをまとめる", () => {
    expect(groupRisks(["差分のレビューをしていない", "差分のレビューをしていない"])).toEqual([{ text: "差分のレビューをしていない", lines: ["差分のレビューをしていない", "差分のレビューをしていない"] }]);
    expect(groupRisks([])).toEqual([]);
  });
});
