// ターミナルへ送る文字の決まり（docs/nd-factory/terminal-panel.md の「出力と貼り付けの守り」と「幅ごとの形」）。端末の表示には触れない

/** 貼る前に、改行を LF にそろえ、タブと改行のほかの制御文字（C0・DEL・C1）を除く */
export function cleanPaste(text: string): string {
  // eslint-disable-next-line no-control-regex -- 制御文字を除くための式
  return text.replace(/\r\n?/g, "\n").replace(/[\0-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

const withoutLastBreaks = (text: string): string => text.replace(/\n+$/, "");

/** 貼り付ける行の数。最後の改行の後は数えない */
export const pasteLines = (text: string): number => withoutLastBreaks(text).split("\n").length;

/** 改行で実行されないよう、1 行にする */
export const pasteAsOneLine = (text: string): string => withoutLastBreaks(text).replace(/\n+/g, " ");

const ESC = "\x1b";

/** スマートフォンのキーボードに無いキー。text はそのまま送る文字、arrow は矢印の符号の最後の 1 字、ctrl は次の 1 文字に効く */
export const TERMINAL_KEYS = [
  { label: "Esc", text: ESC },
  { label: "Tab", text: "\t" },
  { label: "Ctrl", ctrl: true },
  { label: "↑", arrow: "A" },
  { label: "↓", arrow: "B" },
  { label: "←", arrow: "D" },
  { label: "→", arrow: "C" },
  { label: "|", text: "|" },
  { label: "~", text: "~" },
  { label: "/", text: "/" },
] as const;

/** 矢印の符号。`less`・`vim` などが切り替えるモード（DECCKM）で、2 字目が変わる */
export const arrowText = (arrow: string, isApplicationMode: boolean): string => `${ESC}${isApplicationMode ? "O" : "["}${arrow}`;

/** Ctrl と一緒に打った 1 文字。対応する制御文字が無ければ、そのまま返す */
function controlOf(char: string): string {
  if (char === "?") return "\x7f";
  // xterm.js の Ctrl+/ と同じ
  if (char === "/") return "\x1f";
  return /^[ @-~]$/.test(char) ? String.fromCharCode(char.charCodeAt(0) & 0x1f) : char;
}

/** 押してある Ctrl を、打った文の最初の 1 文字に当てる。矢印と、端末が自分で返す知らせ（どれも ESC から始まる 2 字以上）は文字でないので null を返す */
export function applyCtrl(data: string): string | null {
  if (data.length > 1 && data.startsWith(ESC)) return null;
  const [first = ""] = data;
  return controlOf(first) + data.slice(first.length);
}
