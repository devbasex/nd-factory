import type { ToolResult } from "./types.ts";

// ツールの結果にある 1 行の JSON。コマンドの結果からカードを描くもの（守りの検査・要件の案）が使う

/** 結果の文の行。失敗した結果は空 */
function linesOf(result: ToolResult | null): readonly string[] {
  if (result === null || result.isError) return [];
  const text = result.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  return text.trimEnd().split("\n");
}

/** JSON のオブジェクトでない行は null */
function jsonOf(line: string): unknown {
  const text = line.trim();
  if (!text.startsWith("{")) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** 失敗した結果と、最後の行が JSON のオブジェクトでない結果は null */
export function lastJsonOf(result: ToolResult | null): unknown {
  return jsonOf(linesOf(result).at(-1) ?? "");
}

/** どの行の JSON も、後ろの行から順に返す。AI が同じ呼び出しで別の出力を続けても、目当ての行を探せる */
export function* jsonsFromLast(result: ToolResult | null): Generator<unknown> {
  for (const line of linesOf(result).toReversed()) {
    const json = jsonOf(line);
    if (json !== null) yield json;
  }
}
