import { useCallback, useState } from "react";

// 検証依頼の手順に付けた印（docs/nd-factory/detail/decisions.md の「検証依頼」）。ほかのページへ移って戻っても残るように、
// 端末の localStorage に依頼ごとに置く。印は手順の番号だけで、人が書いた文も秘密も含まないので、平文で置き、サインアウトでも消さない。
// 保存できない端末では、ページを開いている間だけ保つ

const KEY = "nd-verify-marks";
/**
 * 覚える依頼の数。古いものから捨てる
 * @internal
 */
export const MARKS_KEPT = 20;

type Kept = [approvalId: string, steps: number[]][];
type Store = Pick<Storage, "getItem" | "setItem">;

// 保存できない端末のための、ページを開いている間の写し
const memory = new Map<string, readonly number[]>();

function storageOf(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readKept(store: Store | null): Kept {
  try {
    const raw: unknown = JSON.parse(store?.getItem(KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((entry): Kept => {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Array.isArray(entry[1])) return [];
      return [[entry[0], (entry[1] as unknown[]).filter((n): n is number => Number.isInteger(n) && (n as number) >= 1)]];
    });
  } catch {
    return [];
  }
}

/**
 * その依頼の手順のうち、印を付けた番号（1 から）
 * @internal
 */
export function readMarks(approvalId: string, store: Store | null = storageOf()): ReadonlySet<number> {
  const kept = readKept(store).find(([id]) => id === approvalId)?.[1] ?? memory.get(approvalId) ?? [];
  return new Set(kept);
}

/**
 * その依頼の印を置き換える。印の無くなった依頼は消し、新しく触った依頼を後ろに置いて、MARKS_KEPT を超えたら古いものを捨てる
 * @internal
 */
export function writeMarks(approvalId: string, steps: ReadonlySet<number>, store: Store | null = storageOf()): void {
  const sorted = [...steps].sort((a, b) => a - b);
  if (sorted.length === 0) memory.delete(approvalId);
  else memory.set(approvalId, sorted);
  const rest = readKept(store).filter(([id]) => id !== approvalId);
  const next: Kept = [...rest, ...(sorted.length === 0 ? [] : [[approvalId, sorted] as [string, number[]]])].slice(-MARKS_KEPT);
  try {
    store?.setItem(KEY, JSON.stringify(next));
  } catch {
    // 容量や設定で保存できなくても、ページを開いている間の写しで続ける
  }
}

/** 手順の印。toggle は番号の印を付け外しし、すぐに端末へ置く */
export function useStepMarks(approvalId: string): { marks: ReadonlySet<number>; toggle: (step: number) => void } {
  const [marks, setMarks] = useState<ReadonlySet<number>>(() => readMarks(approvalId));
  const toggle = useCallback(
    (step: number) => {
      setMarks((before) => {
        const next = new Set(before);
        if (next.has(step)) next.delete(step);
        else next.add(step);
        writeMarks(approvalId, next);
        return next;
      });
    },
    [approvalId],
  );
  return { marks, toggle };
}
