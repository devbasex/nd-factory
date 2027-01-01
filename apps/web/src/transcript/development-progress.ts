import { type DevelopmentProgressCard, developmentProgressCard } from "@nd-factory/contracts/development/progress";
import { lastMatchOf } from "./result-json.ts";
import type { AssistantBlock, ToolResult } from "./types.ts";

// 開発への移行の進みのカード（docs/nd-factory/detail/development-start.md の「進みのカード」）の読み方

/** ツールの結果にある最後の進みのカードを返す。無いか、形が違えば null */
export function developmentProgressOf(result: ToolResult | null): DevelopmentProgressCard | null {
  return lastMatchOf(result, developmentProgressCard);
}

/** 進みのカードを出す呼び出しか */
export function isDevelopmentProgressCall(block: AssistantBlock): boolean {
  return block.type === "tool_use" && block.name === "Bash" && developmentProgressOf(block.result) !== null;
}
