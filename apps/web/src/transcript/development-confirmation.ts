import { type DevelopmentConfirmationCard, developmentConfirmationCard } from "@nd-factory/contracts/development/confirmation";
import { lastJsonOf } from "./result-json.ts";
import type { AssistantBlock, ToolResult } from "./types.ts";

// 開発への移行の、渡すものの確認（issues/3476/design.md の「渡してよい印」）の読み方

/** ツールの結果が確認のカードならそれを返す。形が違えば null */
export function developmentConfirmationOf(result: ToolResult | null): DevelopmentConfirmationCard | null {
  const parsed = developmentConfirmationCard.safeParse(lastJsonOf(result));
  return parsed.success ? parsed.data : null;
}

/** 確認のカードを出す呼び出しか */
export function isDevelopmentConfirmationCall(block: AssistantBlock): boolean {
  return block.type === "tool_use" && block.name === "Bash" && developmentConfirmationOf(block.result) !== null;
}
