import { defineOperation, okItem, type OperationDef, type ResultShape, type SameTarget, type Shape } from "@nd-factory/contracts/operation";
import type { ReasonDef } from "@nd-factory/contracts/reasons";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { createClock } from "@nd-factory/core/clock";
import { z } from "zod";
import { buildItem } from "../../src/offline/item-build.ts";
import type { Draft } from "../../src/offline/outbox.ts";

// 送る列のテストの件。操作の形は未定なので、どの項目も受ける作り物の形で、共通の組み立てに組ませる。
// アイテムは入力・対象の ID（id）・照合の値・移行の ID を並べ、冪等キーは操作の定義が持つときだけ入れる

export type DraftBase = Omit<Draft, "item" | "localId" | "idempotencyKey">;

const any = z.looseObject({});
const clock = createClock();

/** テスト用の書く操作。省いた項目は、どの項目も受ける形・冪等キー無し・同じ対象は "item"・結果は id を返す形・1 回だけ返す値も秘密の入力も無しにする */
type TestWriteInput = {
  idempotencyKey?: boolean;
  item?: Shape;
  sameTarget?: SameTarget;
  targetId?: string | null;
  reasons?: readonly ReasonDef[];
  result?: ResultShape;
  onceOnly?: readonly string[];
  secretInput?: boolean;
};

export const testWrite = (name: string, def: TestWriteInput = {}): OperationDef =>
  defineOperation({
    name,
    features: ["F1"],
    access: "write",
    delegationKind: "run",
    idempotencyKey: def.idempotencyKey ?? false,
    item: def.item ?? any,
    sameTarget: def.sameTarget ?? "item",
    result: def.result ?? okItem(z.object({ id: z.string() })),
    targetId: def.targetId ?? null,
    reasons: def.reasons ?? [],
    onceOnly: def.onceOnly ?? [],
    secretInput: def.secretInput ?? false,
    owner: "#1",
  });

/** 作り物の形の書き込み。冪等キーの有無は、渡さなければ本物の操作の定義に従う */
const anyWrite = (name: string, idempotencyKey = OPERATIONS.some((op) => op.name === name && op.idempotencyKey)): OperationDef =>
  testWrite(name, { idempotencyKey });

export function drafted(base: DraftBase, ops?: readonly OperationDef[]): Draft {
  const op = ops?.find((o) => o.name === base.operation) ?? anyWrite(base.operation);
  const built = buildItem(
    {
      operation: base.operation,
      fields: base.input,
      ids: { id: base.targetId, ...(base.transfer === undefined ? {} : { transfer_id: base.transfer.transferId }) },
      ...(base.check === undefined ? {} : { check: base.check }),
    },
    { clock, ops: [op] },
  );
  if (!built.ok) throw new Error(`テストの件を組めない: ${base.operation}`);
  return { ...base, item: built.item, localId: built.localId, idempotencyKey: built.idempotencyKey };
}
