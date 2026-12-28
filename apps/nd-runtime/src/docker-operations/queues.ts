import type { AreaOperations } from "./area.ts";

// キューの範囲の、Docker の決めた操作。セッションの範囲の `session_exec` で足りるので無い

export const OPERATIONS: AreaOperations<"queues"> = {};
