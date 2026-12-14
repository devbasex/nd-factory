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
  return Object.entries(days).reduce((sum, [day, bytes]) => (inWindow(day, nowMs) ? sum + bytes : sum), 0);
}

// 窓の中の日か（今日を含む直近 30 日）
function inWindow(day: string, nowMs: number): boolean {
  return day >= dayOf(nowMs - (STORED_WINDOW_DAYS - 1) * DAY_MS) && day <= dayOf(nowMs);
}

// 保存の量の判定。直近 30 日の合計が上限以上なら拒み、次の UTC の 0 時までの秒（切り上げ）を返す。
// 上限より小さければ、この要求で上限を超える分（最大で 1 本の要求の 1 MB）も受ける（チャンクの途中で切らないため）
export function judgeStorage(days: StoredBytesByDay | undefined, nowMs: number, limitBytes: number): { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number } {
  if (storedBytesIn30Days(days, nowMs) < limitBytes) return { ok: true };
  const nextMidnight = (Math.floor(nowMs / DAY_MS) + 1) * DAY_MS;
  return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((nextMidnight - nowMs) / 1000)) };
}

// 今日の箱に bytes を足し、窓の外の箱を落とした写像を返す（行の形の上限 31 個に収まる）
export function addStoredBytes(days: StoredBytesByDay | undefined, bytes: number, nowMs: number): StoredBytesByDay {
  const today = dayOf(nowMs);
  const kept = Object.entries(days ?? {}).filter(([day]) => inWindow(day, nowMs));
  const result: Record<string, number> = Object.fromEntries(kept);
  result[today] = (result[today] ?? 0) + bytes;
  return result;
}
