import { z } from "zod";
import { idOf } from "../../src/ids.ts";
import { type ItemObjectShape, okItem, type OperationInput, type ResultShape, type Shape } from "../../src/operation.ts";

export type ReportInput = OperationInput<string, Shape, ResultShape>;

// defineOperation のテストが既定に置く reports.get の読む操作の定義。成功の要素の形（report）はテストごとに渡し、over で項目を差し替える
export function reportsGetInput(report: ItemObjectShape, over: Partial<ReportInput> = {}): ReportInput {
  return {
    name: "reports.get",
    features: ["F8"],
    access: "read",
    delegationKind: "read",
    item: z.strictObject({ report_id: idOf("msg") }),
    result: okItem(report),
    // 書く操作へ変えるテストも同じ対象の決まりを省けないため、既定で "item" を置く（決まりそのもののテストは operation.test.ts の describe("同じ対象の決まり") にある）
    sameTarget: "item",
    owner: "#6",
    ...over,
  };
}
