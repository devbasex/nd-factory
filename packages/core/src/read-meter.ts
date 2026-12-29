import { AsyncLocalStorage } from "node:async_hooks";
import type { TransactItem } from "./conditional-write.ts";

// 要求 1 回が DynamoDB から読んだ量（読み取り単位）と書いた量（書き込み単位）を数える。createDb の読みと書きが、応答に付く量をここへ足す。
// 起点は要求の終わりのログに read_units として出し、多すぎる要求と、索引を読めなかった要求は readWarningOf で見分けて warn にする（docs/nd-factory/detail/cost.md の「読み取りの量の見張り」）

type RowUnits = Map<string, number>;
type Meter = { units: number; readonly unreadableIndexes: Set<string>; readonly readings: Set<string>; readonly writes: Map<string, { units: number; readonly rows: RowUnits }> };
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

// 行の種類。並びの鍵の頭の語（MACHINE#… なら MACHINE）で、無ければ区切りの鍵の頭の語。鍵の残りは ID なのでログに出さない
const KIND = /^[A-Z][A-Z_]*(?=#|$)/;
const kindOf = ({ key }: TransactItem): string => (KIND.exec(key.sk ?? "") ?? KIND.exec(key.pk))?.[0] ?? "other";

const KB = 1024;
// JSON にした長さから見積もる。応答に付く量を分ける割合にだけ使う。JSON にできない bigint で、済んだ書き込みを失敗にしない
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value, (_, v: unknown) => (typeof v === "bigint" ? String(v) : v)));

/**
 * 1 つのテーブルへ書いた量を、今の要求に足す。要求の外の書き込みは数えない。perKb は 1 KB の書き込みの単位（トランザクションは 2）。
 * 応答は行ごとの量を持たないので、行の種類ごとの内訳は見積もる。行の全体が分かる put は大きさで数え、更新と削除は行の全体が分からないので、残りを渡した値の大きさの割合で分ける
 */
export function addWrites(items: readonly TransactItem[], units: number | undefined, perKb: 1 | 2): void {
  const meter = current.getStore();
  const table = items[0]?.table;
  if (meter === undefined || table === undefined || units === undefined) return;
  const written = meter.writes.get(table) ?? { units: 0, rows: new Map<string, number>() };
  meter.writes.set(table, written);
  written.units += units;
  const parts = items.map((item) => ({ kind: kindOf(item), isWhole: item.op === "put", size: Math.ceil(jsonBytes(item.item ?? item.update ?? item.key) / KB) * perKb }));
  const sizeOf = (isWhole: boolean): number => parts.reduce((sum, part) => sum + (part.isWhole === isWhole ? part.size : 0), 0);
  const [whole, partial] = [sizeOf(true), sizeOf(false)];
  const isSplit = partial > 0 && units > whole;
  for (const { kind, isWhole, size } of parts) {
    const share = isSplit ? (isWhole ? size : (size * (units - whole)) / partial) : (size * units) / (whole + partial);
    written.rows.set(kind, (written.rows.get(kind) ?? 0) + share);
  }
}

/** 要求の終わりのログに添える、書いた量の項目。write_units は合計、write_tables はテーブルごとの合計、write_rows は行の種類ごとの見積もり。書いていなければ合計の 0 だけ */
export function writtenOf(): { readonly write_units: number; readonly write_tables?: Readonly<Record<string, number>>; readonly write_rows?: Readonly<Record<string, Readonly<Record<string, number>>>> } {
  const writes = [...(current.getStore()?.writes ?? [])];
  if (writes.length === 0) return { write_units: 0 };
  return {
    write_units: writes.reduce((sum, [, { units }]) => sum + units, 0),
    write_tables: Object.fromEntries(writes.map(([table, { units }]) => [table, units])),
    write_rows: Object.fromEntries(writes.map(([table, { rows }]) => [table, Object.fromEntries([...rows].map(([kind, units]) => [kind, Math.round(units)]))])),
  };
}

/** run の間に読み書きした量を数えて渡す。readUnits は、呼んだ時点までの量を返す */
export function meterReads<T>(run: (readUnits: () => number) => Promise<T>): Promise<T> {
  const meter: Meter = { units: 0, unreadableIndexes: new Set(), readings: new Set(), writes: new Map() };
  return current.run(meter, () => run(() => meter.units));
}
