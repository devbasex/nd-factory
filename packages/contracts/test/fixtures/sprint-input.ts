import { z } from "zod";
import { idOf } from "../../src/ids.ts";
import { type ItemObjectShape, okItem, type OperationInput, type ResultShape, type Shape } from "../../src/operation.ts";

export type SprintInput = OperationInput<string, Shape, ResultShape>;

// defineOperation のテストが既定に置く sprints.get の読む操作の定義。成功の要素の形（sprint）はテストごとに渡し、over で項目を差し替える
export function sprintsGetInput(sprint: ItemObjectShape, over: Partial<SprintInput> = {}): SprintInput {
  return {
    name: "sprints.get",
    features: ["F8"],
    access: "read",
    delegationKind: "read",
    item: z.strictObject({ sprint_id: idOf("spr") }),
    result: okItem(sprint),
    // 書く操作へ変えるテストも同じ対象の決まりを省けないため、既定で "item" を置く（決まりそのもののテストは operation.test.ts の describe("同じ対象の決まり") にある）
    sameTarget: "item",
    owner: "#6",
    ...over,
  };
}
