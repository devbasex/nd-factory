import type { AssistantBlock, ToolResult } from "./types.ts";

// NDF の守りの検査（`ndf safety check`）の結果の読み方（docs/nd-factory/beginner-mode.md の「止めるときに出すもの」）。
// 結果は標準出力の最後の 1 行の JSON（NDF の safety.result.schema.json）。「気をつける」と「止める」だけをカードにし、
// 受け止め・理由・別の道（1 つ以上）・次の一歩の 4 つの欄のどれかが欠けた項目は出さない

type SafetyLevel = "care" | "stop";
export type SafetyFinding = {
  readonly rule: string;
  readonly level: SafetyLevel;
  readonly where: string | null;
  readonly received: string;
  readonly reason: string;
  readonly alternatives: readonly string[];
  readonly nextStep: string;
};
export type SafetyResult = { readonly verdict: SafetyLevel; readonly findings: readonly SafetyFinding[] };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
// 空白だけの文は、欄が欠けたものとして扱う
const filled = (value: unknown): value is string => typeof value === "string" && /\S/.test(value);
const isLevel = (value: unknown): value is SafetyLevel => value === "care" || value === "stop";

function findingOf(item: unknown): SafetyFinding | null {
  if (!isObject(item) || !filled(item["rule"]) || !isLevel(item["level"])) return null;
  const { received, reason, next_step: nextStep, alternatives } = item;
  if (!filled(received) || !filled(reason) || !filled(nextStep) || !Array.isArray(alternatives)) return null;
  const paths = alternatives.filter(filled);
  if (paths.length === 0 || paths.length !== alternatives.length) return null;
  return { rule: item["rule"], level: item["level"], where: filled(item["where"]) ? item["where"] : null, received, reason, alternatives: paths, nextStep };
}

function lastJsonLine(text: string): unknown {
  const line = text.trimEnd().split("\n").at(-1)?.trim() ?? "";
  if (!line.startsWith("{")) return null;
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return null;
  }
}

/** ツールの結果が、カードに出す守りの検査の結果ならそれを返す。「通す」・調べていない・形が違うものは null */
export function safetyResultOf(result: ToolResult | null): SafetyResult | null {
  if (result === null || result.isError) return null;
  const text = result.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  const json = lastJsonLine(text);
  if (!isObject(json) || json["tool"] !== "safety" || !isObject(json["metrics"]) || !Array.isArray(json["items"])) return null;
  const verdict = json["metrics"]["verdict"];
  if (!isLevel(verdict)) return null;
  const findings = json["items"].map(findingOf);
  // 欠けた項目が 1 つでもあれば、結果ごと出さない（別の道の無い「止める」を見せない）
  if (findings.length === 0 || findings.some((finding) => finding === null)) return null;
  const valid = findings as SafetyFinding[];
  // 止めるものを先に並べる
  return { verdict, findings: [...valid.filter((f) => f.level === "stop"), ...valid.filter((f) => f.level === "care")] };
}

/** 守りの検査の結果をカードで出す呼び出しか */
export function isSafetyCall(block: AssistantBlock): boolean {
  return block.type === "tool_use" && block.name === "Bash" && safetyResultOf(block.result) !== null;
}
