import { describe, expect, it } from "vitest";
import { criteriaChanges } from "../src/screens/shared/criteria-changes.ts";

// 前に承認した受け入れ条件との違い（#2559）

describe("受け入れ条件の違い", () => {
  it("同じ文の条件は、並びの順が変わっても違いに数えない", () => {
    expect(criteriaChanges(["月で絞れる", "年で絞れる"], ["年で絞れる", "月で絞れる"])).toEqual({ added: [], removed: [], changed: [] });
  });

  it("近い文の候補が複数あれば、最も近い組を「変えた」にし、残りを「足した」にする", () => {
    expect(criteriaChanges(["1 回に 100 件まで書き出せる"], ["1 回に 100 件まで取り込める", "1 回に 200 件まで書き出せる"])).toEqual({
      added: ["1 回に 100 件まで取り込める"],
      removed: [],
      changed: [{ before: "1 回に 100 件まで書き出せる", after: "1 回に 200 件まで書き出せる" }],
    });
  });

  it("近くない文は、消した条件と足した条件に分ける", () => {
    expect(criteriaChanges(["終わりをメールで知らせる"], ["請求を CSV で書き出せる"])).toEqual({ added: ["請求を CSV で書き出せる"], removed: ["終わりをメールで知らせる"], changed: [] });
  });
});
