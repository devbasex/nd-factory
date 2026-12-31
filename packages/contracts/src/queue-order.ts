import type { QueueItem, QueueOmitted, SessionQueue } from "./rows/local.ts";

// 順番待ちの並び順（#1580。docs/nd-factory/detail/session-queues.md の「順番待ちの並び順」）。API・nd ランタイム・フロントが、どの項目を並べ替えられるかを同じ決まりで決める。
// NDF の並び順はリポジトリごとに持つので、並べ替えはリポジトリの中だけで行う

/** 並べ替えられる順番待ちの項目か。スロットの空きを待つ Issue（確認の Issue を含む）だけで、ほかの PC が実行中のもの・回答の送信待ちのものは動かさない */
export const isOrderable = (item: Pick<QueueItem, "kind" | "result">): boolean => item.kind === "issue" && item.result === "queued";

const LAST = Number.MAX_SAFE_INTEGER;

/** 始まる見込みの順。NDF が返した計画の全体の順（start_position）で比べ、無ければリポジトリの中の並び順で比べる。どちらも無いものは後ろ */
export const byStart = (a: Pick<QueueItem, "position" | "start_position">, b: Pick<QueueItem, "position" | "start_position">): number =>
  (a.start_position ?? LAST) - (b.start_position ?? LAST) || (a.position ?? LAST) - (b.position ?? LAST);

/** 人が動いても空きができても、すぐには始まらない状態（着手の条件・前工程・確かめの残り・続きを待つもの） */
const HELD_RESULTS: ReadonlySet<string> = new Set(["blocked", "waiting_on", "verifying", "continues"]);

/** 計画が待機（順番待ち）か条件待ちなどに置いている項目か。止まりでなく、待てば進む */
export const isPlanWaiting = (item: Pick<QueueItem, "kind" | "result">): boolean => isOrderable(item) || HELD_RESULTS.has(item.result);

/** 知らせの状態。流してよい範囲の外の Issue・対の Issue の片方だけが済んだもの・別のセッションへ渡したもの */
const NOTICE_RESULTS = ["out_of_scope", "half_done", "transferred"] as const;

/** 上限まで絞るときに残す順の表（#3881）。上の組から枠を使う。NDF が足した状態は、ここに書くまで知らせと同じ組にする */
const KEEP_ORDER: readonly (readonly string[])[] = [
  ["running"],
  // 人の作業・判断・対処を待つものと、ほかの PC が流しているもの
  [
    ...["human_work", "asking", "approval_held", "unapproved", "escalated", "answered", "handed", "operation_answered", "on_hold", "locked"],
    ...["stuck", "repeated", "auth_stopped", "disk_low", "filter_stopped", "gone_keys_stopped", "main_dir_behind", "disconnected"],
  ],
  ["queued"],
  // 待てば進むもの。retrying は、失敗した棚卸しと課題発見が次の時期を待つもの
  [...HELD_RESULTS, "retrying"],
  NOTICE_RESULTS,
  ["done"],
];
const KEEP_RANKS: ReadonlyMap<string, number> = new Map(KEEP_ORDER.flatMap((results, rank) => results.map((result) => [result, rank] as const)));
const rankOf = (result: string): number => KEEP_RANKS.get(result) ?? KEEP_ORDER.indexOf(NOTICE_RESULTS);
const QUEUED_RANK = rankOf("queued");

/** 項目を残す順。Issue でない順番待ち（棚卸し）は、始まる見込みの順を持たないので、ロックの空きを待つもの（locked）と同じにする */
const keepRank = (item: QueueItem): number => rankOf(item.result === "queued" && !isOrderable(item) ? "locked" : item.result);

/**
 * キューの項目を max 件まで絞る（#2625。session-queues.md の「キューの項目の絞り方」）。順番待ちは始まる見込みの順に、ほかはリポジトリから 1 件ずつ順に取る。
 * どのリポジトリの順番待ちの先頭も必ず残す。返す並びは、渡された並びのまま
 */
export function pickItems(items: readonly QueueItem[], max: number): QueueItem[] {
  if (items.length <= max) return [...items];
  const taken = new Map<string, number>();
  const ranked = items.map((item) => {
    const rank = keepRank(item);
    const key = `${rank}/${item.repo}`;
    const turn = taken.get(key) ?? 0;
    taken.set(key, turn + 1);
    return { item, rank, turn };
  });
  ranked.sort((a, b) => a.rank - b.rank || (a.rank === QUEUED_RANK ? byStart(a.item, b.item) : a.turn - b.turn));
  const queued = ranked.filter(({ rank }) => rank === QUEUED_RANK).map(({ item }) => item);
  const heads = queued.filter((item, index) => queued.findIndex(({ repo }) => repo === item.repo) === index);
  const kept = new Set([...new Set([...heads, ...ranked.map(({ item }) => item)])].slice(0, max));
  return items.filter((item) => kept.has(item));
}

/** 絞って外した項目の数を、リポジトリ・状態・確認の Issue かごとに。同じ Issue の別の項目を残していれば数えない */
export function omittedItems(items: readonly QueueItem[], kept: readonly QueueItem[]): QueueOmitted[] {
  const nameOf = ({ repo, name }: QueueItem): string => `${repo}/${name}`;
  const seen = new Set(kept.map(nameOf));
  const counts = new Map<string, QueueOmitted>();
  for (const item of items) {
    if (seen.has(nameOf(item))) continue;
    seen.add(nameOf(item));
    const { repo, result, verifies } = item;
    const key = `${repo}/${result}/${verifies !== undefined}`;
    counts.set(key, { repo, result, ...(verifies === undefined ? {} : { verifies: true }), count: (counts.get(key)?.count ?? 0) + 1 });
  }
  return [...counts.values()];
}

/** そのリポジトリ（キューの項目のディレクトリの名前）の、並べ替えられる順番待ちの項目を、今の並び順（並び順の無いものは後ろ）に */
export function orderableItems(queue: Pick<SessionQueue, "items">, repo: string): QueueItem[] {
  return queue.items.filter((item) => item.repo === repo && isOrderable(item)).sort((a, b) => (a.position ?? LAST) - (b.position ?? LAST));
}

/** 2 つの名前の並びが、同じ名前を同じ順に持つか */
export const sameOrder = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((name, i) => name === b[i]);

/** 2 つの名前の並びが、順を問わず同じ名前をそろえて持つか（重なりの無いもの同士） */
export const sameMembers = (a: readonly string[], b: readonly string[]): boolean => new Set(a).size === a.length && sameOrder([...a].sort(), [...b].sort());
