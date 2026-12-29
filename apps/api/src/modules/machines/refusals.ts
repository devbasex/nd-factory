import type { Id } from "@nd-factory/core/ids";

// 照合を通った後に断った手元のマシンの要求を、件数にまとめる（docs/nd-factory/detail/audit-records.md の「件数にまとめた行」）。
// 同じ要求の初めの 1 件はすぐ書き、続く分は関数の実行環境ごとに 1 分 1 行へまとめる。どの行を書くかだけを決め、書くのは呼び手

export type Refusal = {
  readonly userId: Id<"usr">;
  readonly machineId: Id<"mch">;
  // 操作の名前（$connect は null）
  readonly operation: string | null;
  readonly status: number;
  readonly reasons: readonly string[];
  readonly requestId: string;
  readonly at: string;
};

export type RefusalCounts = {
  // write は、まとめた最初の要求と件数を 1 行に書き、書けたかを返す。書けなければ、その分も次の行に数える
  readonly record: (refusal: Refusal, nowMs: number, write: (first: Refusal, count: number) => Promise<boolean>) => Promise<void>;
};

const WINDOW_MS = 60_000;
// 覚えておく「同じ要求」の数の上限。超えたら、最も前に書いたものから忘れる（忘れた要求は、次に断ったときにすぐ書く）
const REMEMBERED_MAX = 1_000;

// まだ書いていない分。first は、その最初の要求
type Waiting = { readonly first: Refusal; readonly count: number };

export function createRefusalCounts(): RefusalCounts {
  const remembered = new Map<string, { readonly writeAfterMs: number; readonly waiting: Waiting | null }>();
  const remember = (key: string, writeAfterMs: number, waiting: Waiting | null): void => {
    remembered.delete(key);
    const oldest = remembered.keys().next();
    if (remembered.size >= REMEMBERED_MAX && oldest.done !== true) remembered.delete(oldest.value);
    remembered.set(key, { writeAfterMs, waiting });
  };
  return {
    async record(refusal, nowMs, write) {
      const key = JSON.stringify([refusal.userId, refusal.machineId, refusal.operation, refusal.status, refusal.reasons]);
      const before = remembered.get(key);
      const waiting = { first: before?.waiting?.first ?? refusal, count: (before?.waiting?.count ?? 0) + 1 };
      if (before !== undefined && nowMs < before.writeAfterMs) {
        remembered.set(key, { ...before, waiting });
        return;
      }
      const written = await write(waiting.first, waiting.count);
      remember(key, written ? nowMs + WINDOW_MS : nowMs, written ? null : waiting);
    },
  };
}
