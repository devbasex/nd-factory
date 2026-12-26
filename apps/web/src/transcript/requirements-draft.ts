import { type RequirementsDraft, requirementsDraft } from "@nd-factory/contracts/onboarding";
import { lastJsonOf } from "./result-json.ts";
import type { AssistantBlock, DisplayUnit, ToolResult } from "./types.ts";

// オンボーディングの要件の案（docs/nd-factory/onboarding.md の「要件の案を見せて決める」）の読み方。
// ミッションのセッションの AI が打つ `onboarding draft` の結果から読む

/** ツールの結果が要件の案ならそれを返す。形が違えば null */
export function requirementsDraftOf(result: ToolResult | null): RequirementsDraft | null {
  const parsed = requirementsDraft.safeParse(lastJsonOf(result));
  return parsed.success ? parsed.data : null;
}

/** 要件の案をカードで出す呼び出しか */
export function isRequirementsCall(block: AssistantBlock): boolean {
  return block.type === "tool_use" && block.name === "Bash" && requirementsDraftOf(block.result) !== null;
}

/** 直せるのは最後の案だけ。answered は、その案の後に、カードから送った文（leads のどれかで始まる）が会話に載っているか */
export type LatestDraft = { readonly id: string; readonly answered: boolean };

export function latestDraftOf(units: readonly DisplayUnit[], leads: readonly string[]): LatestDraft | null {
  const idOf = (unit: DisplayUnit): string | null => {
    const block = unit.kind === "assistant" ? unit.blocks.findLast(isRequirementsCall) : undefined;
    return block?.type === "tool_use" ? block.id : null;
  };
  const at = units.findLastIndex((unit) => idOf(unit) !== null);
  const id = at < 0 ? null : idOf(units[at]!);
  if (id === null) return null;
  return { id, answered: units.slice(at + 1).some((unit) => unit.kind === "human" && leads.some((lead) => unit.text.trimStart().startsWith(lead))) };
}
