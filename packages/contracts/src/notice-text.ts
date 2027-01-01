// 通知の文の長さの決まり（docs/nd-factory/detail/decisions.md の「通知先」）。Web Push・Slack・PC の OS の通知が共に使う。
// 長さは半角の文字数で数え、日本語などの広い字は 1 文字を 2 と数える

/** 送る題と本文の上限。超えた分は後ろから切る */
export const NOTICE_TITLE_MAX = 80;
export const NOTICE_BODY_MAX = 240;
/** プロジェクトの名前と PC の名前の上限。長い名前が、することを押し出さないようにする */
export const NOTICE_NAME_MAX = 16;

const LAST_NARROW = 0xff;
const ELLIPSIS = "…";
const widthOf = (char: string): number => ((char.codePointAt(0) ?? 0) > LAST_NARROW ? 2 : 1);

/** 半角の文字数で数えた長さ */
export const noticeWidth = (text: string): number => [...text].reduce((sum, char) => sum + widthOf(char), 0);

/** 改行と、見えない文字・文の向きを変える文字を空白にし、max（半角の文字数）を超えたら後ろを「…」で切る */
export function noticeLine(text: string, max = Number.POSITIVE_INFINITY): string {
  const line = text.replace(/[\p{C}\p{Z}]+/gu, " ").trim();
  if (noticeWidth(line) <= max) return line;
  let kept = "";
  let width = widthOf(ELLIPSIS);
  for (const char of line) {
    width += widthOf(char);
    if (width > max) break;
    kept += char;
  }
  return `${kept.trimEnd()}${ELLIPSIS}`;
}
