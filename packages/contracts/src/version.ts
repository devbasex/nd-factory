// 年月日の番号（docs/nd-factory/detail/repository.md の「バージョン」）。反映の準備の段が dev の番号を取れないときと、
// パイプラインの無い設置で使う。コミットの時刻から決まり、人は決めない。
// 比べる値は 2026.1216.2230（年・月日・時分。semver として正しいよう、先頭に 0 を付けない）、人に見せる形は 2026.12.16-2230。
// どちらも日本時間で、夏時間が無いので時刻の順と値の順がいつも同じになる

const JST_MINUTES = 9 * 60;
const DATE_VERSION = /^(\d{4})\.(\d{1,2})(\d{2})\.(\d{1,4})$/;

/** 比べる値。minute は UTC 1970-01-01 からの分 */
export function dateVersion(minute: number): string {
  const at = new Date((minute + JST_MINUTES) * 60_000);
  return `${at.getUTCFullYear()}.${(at.getUTCMonth() + 1) * 100 + at.getUTCDate()}.${at.getUTCHours() * 100 + at.getUTCMinutes()}`;
}

/** 比べる値が年月日の番号か。dev の番号（12.21.1-dev.5）と 0.x は false */
export const isDatedVersion = (version: string): boolean => DATE_VERSION.test(version);

/** 人に見せる形。年月日の番号でないもの（dev の番号や 0.x の nd ランタイムなど）は、そのまま返す */
export function displayVersion(version: string): string {
  const [, year, month = "", day, time = ""] = DATE_VERSION.exec(version) ?? [];
  return year === undefined ? version : `${year}.${month.padStart(2, "0")}.${day}-${time.padStart(4, "0")}`;
}
