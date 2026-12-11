// 手元の会話の保存の量の数え方。行を読み書きしない。
// マシンの行の stored_bytes_by_day は、UTC の日付 YYYY-MM-DD から、その日に受けたチャンクの本文のバイト数への写像

export type StoredBytesByDay = Readonly<Record<string, number>>;

// 保存の量の窓（今日を含む日数）
const STORED_WINDOW_DAYS = 30;

const DAY_MS = 86_400_000;

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// 今日を含む直近 30 日の箱の合計。窓の外の日（30 日前より古い日と、今日より先の日）は数えない
export function storedBytesIn30Days(days: StoredBytesByDay | undefined, nowMs: number): number {
  if (days === undefined) return 0;
  const first = dayOf(nowMs - (STORED_WINDOW_DAYS - 1) * DAY_MS);
  const last = dayOf(nowMs);
  return Object.entries(days).reduce((sum, [day, bytes]) => (day >= first && day <= last ? sum + bytes : sum), 0);
}
