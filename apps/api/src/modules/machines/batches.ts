import type { BatchItemResult } from "@nd-factory/contracts/machine-endpoint";
import type { z } from "zod";
import type { Refusal } from "./refusals.ts";

// 束で送った要求を 1 件ずつ確かめ、形の誤った件だけを断って、ほかの件を通す（docs/nd-factory/refusal-rules.md の「断ってよい理由」、#3829）

/** 形の誤った件の結果。中身を作るのは nd ランタイムで、出した側が直して出し直せるものではない */
export const ITEM_INVALID = { result: "refused", reason: "item_invalid", next: "none" } as const satisfies Refusal & BatchItemResult;

export type Batch<Request> = {
  /** 形の正しい件だけの要求。正しい件が 1 つも無ければ null */
  readonly request: Request | null;
  /** 並びの項目ごとの、断った件の位置（小さい順）。断った件の無い項目は持たない */
  readonly refused: ReadonlyMap<string, readonly number[]>;
};

/**
 * 束の要求を読む。`keys` は 1 件ずつ断る並びの項目で、2 つ目からは省ける項目。
 * 1 件ずつの誤りでないもの（知らない項目・件数の超過・同じ ID の重なりなど）があれば、どの件が正しいかを決められないので null を返す
 */
export function readBatch<Request>(schema: z.ZodType<Request>, json: unknown, keys: readonly [string, ...string[]]): Batch<Request> | null {
  const whole = schema.safeParse(json);
  if (whole.success) return { request: whole.data, refused: new Map() };
  const refused = new Map<string, number[]>();
  for (const { path } of whole.error.issues) {
    const [key, at] = path;
    if (typeof key !== "string" || !keys.includes(key) || typeof at !== "number") return null;
    refused.set(key, [...new Set([...(refused.get(key) ?? []), at])].sort((a, b) => a - b));
  }
  // 誤りの場所がどれも並びの件の中なので、json は物で、断った項目は配列である
  const rest = { ...(json as Record<string, unknown>) };
  for (const [key, bad] of refused) {
    const kept = (rest[key] as readonly unknown[]).filter((_, at) => !bad.includes(at));
    if (kept.length === 0 && key !== keys[0]) delete rest[key];
    else rest[key] = kept;
  }
  const valid = schema.safeParse(rest);
  if (valid.success) return { request: valid.data, refused };
  const isAllRefused = keys.every((key) => rest[key] === undefined || (rest[key] as readonly unknown[]).length === 0);
  return isAllRefused ? { request: null, refused } : null;
}

/** 通した件の結果の間に、断った件の結果を、送った並びの位置（`refused`。小さい順）で戻す */
export function placeRefused<Result>(results: readonly Result[], refused: readonly number[], answer: Result): Result[] {
  const placed = [...results];
  for (const at of refused) placed.splice(at, 0, answer);
  return placed;
}
