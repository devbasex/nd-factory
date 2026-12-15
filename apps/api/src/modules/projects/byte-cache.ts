// 文字列をメモリーに控える。合計が上限を超えたら、使っていない古いものから消す

export type ByteCache = { get(key: string): string | undefined; set(key: string, value: string): void };

export function createByteCache(maxBytes: number): ByteCache {
  const entries = new Map<string, string>();
  let used = 0;
  // JavaScript の文字列は 1 文字 2 バイトとして数える
  const bytesOf = (key: string, value: string): number => (key.length + value.length) * 2;
  const remove = (key: string): void => {
    const value = entries.get(key);
    if (value === undefined) return;
    entries.delete(key);
    used -= bytesOf(key, value);
  };
  return {
    get(key) {
      const value = entries.get(key);
      if (value === undefined) return undefined;
      // Map は足した順に並ぶ。使ったものを後ろへ移す
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, value) {
      remove(key);
      if (bytesOf(key, value) > maxBytes) return;
      entries.set(key, value);
      used += bytesOf(key, value);
      for (const oldest of entries.keys()) {
        if (used <= maxBytes) break;
        remove(oldest);
      }
    },
  };
}
