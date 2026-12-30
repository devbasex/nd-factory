import { z } from "zod";

// 上限に当たったときの数の形（docs/nd-factory/refusal-rules.md の「断る・待たせる・減らすときに出すもの」）。
// 失敗の結果（item-failure.ts）・要求全体の誤り（reasons.ts）・断った結果（refusal.ts）が、同じ形を使う

const amount = z.number().nonnegative();

// 今の値と上限
export const overLimit = z.strictObject({ now: amount, limit: amount, unit: z.enum(["items", "bytes", "MB", "GB"]) });

// 待っても通らない上限（理由の表で ground が capacity のもの）で断ったときの、今の値・上限・減らし方。
// 減らし方の split は分けて送る、remove は使わないものを削除する、stop は使っていないものを止めるか閉じる、shrink は中身を小さくする
export const capacity = overLimit.extend({ reduce: z.enum(["split", "remove", "stop", "shrink"]) });

export type Capacity = z.infer<typeof capacity>;
