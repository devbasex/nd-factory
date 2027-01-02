import { availableParallelism } from "node:os";

/** 手元の 1 回の vitest が使うワーカーの数の上限。手元のマシンは、並んで流れるほかの検査と分け合う（#4248） */
const LOCAL_LIMIT = 4;

/** 手元の vitest のワーカーの数。上限に届かないマシンでは、Vitest の既定と同じくコアの数より 1 つ少なくする */
export const localMaxWorkers = (cores = availableParallelism()): number => Math.max(1, Math.min(LOCAL_LIMIT, cores - 1));
