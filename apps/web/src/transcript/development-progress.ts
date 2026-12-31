import { type DevelopmentProgressCard, developmentProgressCard } from "@nd-factory/contracts/development/progress";
import { lastJsonOf } from "./result-json.ts";
import type { AssistantBlock, ToolResult } from "./types.ts";

// 開発への移行の進みのカード（docs/nd-factory/detail/development-start.md の「進みのカード」）の読み方

/** ツールの結果が進みのカードならそれを返す。形が違えば null */
export function developmentProgressOf(result: ToolResult | null): DevelopmentProgressCard | null {
  const parsed = developmentProgressCard.safeParse(lastJsonOf(result));
  return parsed.success ? parsed.data : null;
}

/** 進みのカードを出す呼び出しか */
export function isDevelopmentProgressCall(block: AssistantBlock): boolean {
  return block.type === "tool_use" && block.name === "Bash" && developmentProgressOf(block.result) !== null;
}
