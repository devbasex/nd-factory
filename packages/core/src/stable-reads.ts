import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";

/**
 * 今の stable が読めるデータの形の番号の上限（docs/nd-factory/release-channels.md の「1 組だけの仕事が書く形」）。これを超える形を、stable の人も読む行に書かない。
 * stable がまだ無い間は制限なし（Infinity）を返す。値が番号でなければ、制限なしとみなさずに投げる
 */
export function stableReadsTo(env: Readonly<Record<string, string | undefined>>): number {
  const value = env[API_ENV_NAMES.stableDataReadsTo] ?? "";
  if (value === "") return Number.POSITIVE_INFINITY;
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`${API_ENV_NAMES.stableDataReadsTo} がデータの形の番号でない`);
  return Number(value);
}
