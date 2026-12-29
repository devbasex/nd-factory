import { AsyncLocalStorage } from "node:async_hooks";

// 要求 1 回が DynamoDB から読んだ量（読み取り単位）を数える。createDb の読みが、応答に付く量をここへ足す。
// 起点は要求の終わりのログに read_units として出し、多すぎる要求と、索引を読めなかった要求は readWarningOf で見分けて warn にする（docs/nd-factory/detail/cost.md の「読み取りの量の見張り」）

type Meter = { units: number; readonly unreadableIndexes: Set<string>; readonly readings: Set<string> };
const current = new AsyncLocalStorage<Meter>();

/** 要求 1 回の読み取り単位が、この値以上なら多すぎるとみなす。強整合で 1 MB を読む量（256 単位）の 2 倍 */
export const HEAVY_READ_UNITS = 512;
export const isHeavyRead = (units: number): boolean => units >= HEAVY_READ_UNITS;

/** 読んだ量を今の要求に足す。要求の外の読みは数えない */
export function addReadUnits(units: number | undefined): void {
  const meter = current.getStore();
  if (meter !== undefined) meter.units += units ?? 0;
}

/** 読めずに前の読み方へ替えた索引を、今の要求に残す */
export function noteUnreadableIndex(index: string): void {
  current.getStore()?.unreadableIndexes.add(index);
}

/** 重さの違う読み方を持つ操作が、どの読み方をしたかを今の要求に残す。reading は決まった語だけにし、ID と中身を渡さない */
export function noteReading(reading: string): void {
  current.getStore()?.readings.add(reading);
}

/** 要求の終わりのログに添える読み方の項目。読み方を残さない操作では空。要素ごとに読み方が違う要求は、量を分けられないので mixed にする */
export function readingOf(): { readonly reading?: string } {
  const [reading, ...others] = current.getStore()?.readings ?? [];
  if (reading === undefined) return {};
  return { reading: others.length === 0 ? reading : "mixed" };
}

/** 要求の終わりのログを warn にする理由の項目。多すぎる読みと、読めなかった索引。どちらも無ければ null */
export function readWarningOf(units: number): { heavy_read?: true; unreadable_indexes?: string[] } | null {
  const indexes = [...(current.getStore()?.unreadableIndexes ?? [])];
  if (!isHeavyRead(units) && indexes.length === 0) return null;
  return { ...(isHeavyRead(units) ? { heavy_read: true as const } : {}), ...(indexes.length === 0 ? {} : { unreadable_indexes: indexes }) };
}

/** run の間に読んだ量を数えて渡す。readUnits は、呼んだ時点までの量を返す */
export function meterReads<T>(run: (readUnits: () => number) => Promise<T>): Promise<T> {
  const meter: Meter = { units: 0, unreadableIndexes: new Set(), readings: new Set() };
  return current.run(meter, () => run(() => meter.units));
}
