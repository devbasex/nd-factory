import { z } from "zod";

// ---- 版と量の上限 ----

// nd ランタイムがすべての要求（WebSocket の $connect を含む）に載せるヘッダ。426 の応答のヘッダは ND-Runtime-Min-Version
export const RUNTIME_VERSION_HEADER = "ND-Runtime-Version";
export const RUNTIME_MIN_VERSION_HEADER = "ND-Runtime-Min-Version";

// サーバーが受ける最小の版の既定。形の互換を外す変更のときだけ人が上げる（反映のたびの nd ランタイムの版にしない）。
// 設置の設定の local.min_runtime_version で上げられる。0.3.0 は、PC のシェルの会話を送る版（0.2 台まで）を受けない最初の版（#744）
export const ND_RUNTIME_MIN_VERSION = "0.3.0";

// 同じヘッダの並びで、nd ランタイムが使える機能の名前（RUNTIME_FEATURES）を , でつないで知らせる。サービスは、機能の有無をこれで決める（runtime-update.md の「使える機能の知らせ」）
export const RUNTIME_FEATURES_HEADER = "ND-Runtime-Features";

// 426 と 429 の本文。待つ秒はヘッダ Retry-After だけに置く。min_version は 426 のときだけ
export const machineProblem = z.discriminatedUnion("status", [
  z.strictObject({ type: z.literal("about:blank"), status: z.literal(426), reason: z.literal("runtime_outdated"), min_version: z.string().min(1).max(64) }),
  z.strictObject({ type: z.literal("about:blank"), status: z.literal(429), reason: z.enum(["request_limit", "storage_limit"]) }),
]);
export type MachineProblem = z.infer<typeof machineProblem>;
