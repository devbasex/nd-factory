import type { QueueItem, SessionQueue } from "./rows/local.ts";

// 順番待ちの並び順（#1580。docs/nd-factory/detail/session-queues.md の「順番待ちの並び順」）。API・nd ランタイム・フロントが、どの項目を並べ替えられるかを同じ決まりで決める。
// NDF の並び順はリポジトリごとに持つので、並べ替えはリポジトリの中だけで行う

/** 並べ替えられる順番待ちの項目か。スロットの空きを待つ Issue（確認の Issue を含む）だけで、ほかの PC が実行中のもの・回答の送信待ちのものは動かさない */
export const isOrderable = (item: Pick<QueueItem, "kind" | "result">): boolean => item.kind === "issue" && item.result === "queued";

/** そのリポジトリ（キューの項目のディレクトリの名前）の、並べ替えられる順番待ちの項目を、今の並び順（並び順の無いものは後ろ）に */
export function orderableItems(queue: Pick<SessionQueue, "items">, repo: string): QueueItem[] {
  const last = Number.MAX_SAFE_INTEGER;
  return queue.items.filter((item) => item.repo === repo && isOrderable(item)).sort((a, b) => (a.position ?? last) - (b.position ?? last));
}

/** 2 つの名前の並びが、同じ名前を同じ順に持つか */
export const sameOrder = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((name, i) => name === b[i]);

/** 2 つの名前の並びが、順を問わず同じ名前をそろえて持つか（重なりの無いもの同士） */
export const sameMembers = (a: readonly string[], b: readonly string[]): boolean => new Set(a).size === a.length && sameOrder([...a].sort(), [...b].sort());
