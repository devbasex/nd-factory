import { AsyncLocalStorage } from "node:async_hooks";

// 要求 1 回が DynamoDB から読んだ量（読み取り単位）を数える。createDb の読みが、応答に付く量をここへ足す。
// 起点は要求の終わりのログに read_units として出し、多すぎる要求は isHeavyRead で見分けて warn にする（docs/nd-factory/detail/cost.md の「読み取りの量の見張り」）

type Meter = { units: number };
const current = new AsyncLocalStorage<Meter>();

/** 要求 1 回の読み取り単位が、この値以上なら多すぎるとみなす。強整合で 1 MB を読む量（256 単位）の 2 倍 */
export const HEAVY_READ_UNITS = 512;
export const isHeavyRead = (units: number): boolean => units >= HEAVY_READ_UNITS;

/** 読んだ量を今の要求に足す。要求の外の読みは数えない */
export function addReadUnits(units: number | undefined): void {
  const meter = current.getStore();
  if (meter !== undefined) meter.units += units ?? 0;
}

/** run の間に読んだ量を数えて渡す。readUnits は、呼んだ時点までの量を返す */
export function meterReads<T>(run: (readUnits: () => number) => Promise<T>): Promise<T> {
  const meter: Meter = { units: 0 };
  return current.run(meter, () => run(() => meter.units));
}
