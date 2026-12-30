import { describe, expect, it } from "vitest";
import { itemFailure } from "../src/item-failure.ts";
import { itemReasonsOf } from "../src/operation.ts";
import { OPERATIONS } from "../src/operations/index.ts";
import { ITEM_REASONS, REQUEST_REASONS, type ReasonDef } from "../src/reasons.ts";
import { refusal } from "../src/refusal.ts";

const MEMORY = { result: "refused", reason: "memory_limit", next: "reduce", detail: { now: 18, limit: 16, unit: "GB" } };

describe("断った・待たせた・減らした結果の形", () => {
  it.each([
    ["上限の数を持つ断り", MEMORY],
    ["待たせている結果", { result: "held", reason: "machine_offline", next: "wait" }],
    ["人が妨げを除けば続く、待たせている結果", { result: "held", reason: "terminal_draft", next: "unblock" }],
    ["残りの数を持つ、減らした結果", { result: "reduced", reason: "too_many_items", next: "none", detail: { remaining: 3 } }],
  ])("受ける: %s", (_label, value) => {
    expect(refusal.parse(value)).toEqual(value);
  });

  it.each([
    ["もう終わっている（closed）", { ...MEMORY, result: "closed" }],
    ["次にすることが無い", { result: "refused", reason: "memory_limit" }],
    ["コードでなく文の理由", { ...MEMORY, reason: "メモリが足りない" }],
    ["detail の決めていない項目", { ...MEMORY, detail: { ...MEMORY.detail, project: "acme" } }],
    ["detail の自由な文", { ...MEMORY, detail: { ...MEMORY.detail, unit: "acme のメモリ" } }],
    ["応答に載せない ground", { ...MEMORY, ground: "capacity" }],
  ])("受けない: %s", (_label, value) => {
    expect(refusal.safeParse(value).success).toBe(false);
  });
});

describe("理由が、断ってよい理由のどれに当たるか", () => {
  const reasons: readonly ReasonDef[] = [...REQUEST_REASONS, ...ITEM_REASONS, ...OPERATIONS.flatMap((op) => op.reasons)];

  // 型でも必須だが、型を外して足した行（as や、組み立てた行）も見つける
  it("共通の理由と、すべての操作の理由に、ground の無い行が無い", () => {
    expect(reasons.filter((r: Partial<ReasonDef>) => r.ground === undefined).map((r) => r.code)).toEqual([]);
  });

  it("同じコードの ground は、どの操作でも同じ", () => {
    const grounds = new Map(reasons.map((r) => [r.code, r.ground]));
    expect(reasons.filter((r) => grounds.get(r.code) !== r.ground).map((r) => r.code)).toEqual([]);
  });

  it("どの操作の失敗の結果の形も、ground を受けない", () => {
    const accepted = OPERATIONS.flatMap((op) => {
      const schema = itemFailure(itemReasonsOf(op));
      return itemReasonsOf(op).flatMap(({ code, status, ground }) => {
        const failure = { ok: false, status, reason: code };
        expect(schema.safeParse(failure).success).toBe(true);
        return schema.safeParse({ ...failure, ground }).success ? [`${op.name}: ${code}`] : [];
      });
    });
    expect(accepted).toEqual([]);
  });
});
