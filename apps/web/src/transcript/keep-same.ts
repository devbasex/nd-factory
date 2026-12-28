import type { DisplayUnit } from "./types.ts";

// Worker から届く単位は毎回作り直された値なので、中身が前と同じ単位は前の値を使い、フロントが描き直さないようにする（#1144）
const printed = new WeakMap<DisplayUnit, string>();

function printOf(unit: DisplayUnit): string {
  let text = printed.get(unit);
  if (text === undefined) {
    text = JSON.stringify(unit);
    printed.set(unit, text);
  }
  return text;
}

/** next のうち、同じ鍵で中身も同じ単位を before の値に置き換える。1 つも変わらなければ before をそのまま返す */
export function keepSame(before: readonly DisplayUnit[], next: readonly DisplayUnit[]): readonly DisplayUnit[] {
  if (before.length === 0) return next;
  const byKey = new Map(before.map((unit) => [unit.key, unit]));
  const units = next.map((unit) => {
    const old = byKey.get(unit.key);
    return old !== undefined && printOf(old) === printOf(unit) ? old : unit;
  });
  return units.length === before.length && units.every((unit, i) => unit === before[i]) ? before : units;
}
