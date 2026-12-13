// ツールの結果・人の発言などの長い文を畳む純粋な関数（docs/nd-factory/detail/local-conversation.md の「決めたことと理由」）。文は変えず、頭の部分と残りの行の数を返す

export type FoldLimit = { lines: number; chars: number };

/** 頭の部分と、残りの行の数を返す。上限（行数と字数のどちらも）に収まれば全文を返し、残りは 0。字数の上限は頭の部分の字数で数える */
export function foldText(text: string, limit: FoldLimit): { head: string; restLines: number } {
  // 末尾の 1 つの改行は、次の行を始めないので数えない
  const counted = text.endsWith("\n") ? text.slice(0, -1) : text;
  const total = counted.split("\n").length;
  if (total <= limit.lines && text.length <= limit.chars) return { head: text, restLines: 0 };
  const byLines = counted.split("\n").slice(0, limit.lines).join("\n");
  const head = byLines.length > limit.chars ? byLines.slice(0, limit.chars) : byLines;
  // 切った所が行の途中なら、その行は残りに数える
  const cutMidLine = head.length < counted.length && counted[head.length] !== "\n";
  const shown = head.split("\n").length - (cutMidLine ? 1 : 0);
  return { head, restLines: Math.max(1, total - shown) };
}

/** 差分の 1 行の種類。`+++`・`---` の見出しの行は追加・削除に数えない */
export function diffLineKind(line: string): "add" | "del" | "hunk" | "plain" {
  if (line.startsWith("+++") || line.startsWith("---")) return "plain";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "plain";
}

const DIFF_HEAD = ["diff --git", "--- ", "+++ ", "@@ "] as const;

/** 頭の 5 行に差分の見出しの行があれば真 */
export function looksLikeDiff(text: string): boolean {
  return text
    .split("\n", 5)
    .some((line) => DIFF_HEAD.some((head) => line.startsWith(head)));
}
