import type { ToolResult } from "./types.ts";

// ツールの結果の最後の 1 行の JSON。コマンドの結果からカードを描くもの（守りの検査・要件の案）が使う

/** 失敗した結果と、最後の行が JSON のオブジェクトでない結果は null */
export function lastJsonOf(result: ToolResult | null): unknown {
  if (result === null || result.isError) return null;
  const text = result.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  const line = text.trimEnd().split("\n").at(-1)?.trim() ?? "";
  if (!line.startsWith("{")) return null;
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return null;
  }
}
