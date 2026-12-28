import type { UnderstandingViewpoint } from "@nd-factory/contracts/values";
import { z } from "zod";
import { lastJsonOf } from "./result-json.ts";
import type { DisplayUnit, ToolResult } from "./types.ts";

// NDF の学ぶ問い（区分 `ndf-ask:learn`）の読み方（docs/nd-factory/beginner-mode.md の「学ぶ問いのカード」）。
// `ndf ask open` が標準出力の最後の 1 行に出す結果 JSON（NDF の ask.schema.json の learn）から読む

// 決まった場所に決まった言葉が入り、空白だけの文は欠けたものとして扱う
const filled = z.string().regex(/\S/);
// NDF の観点の名前から、理解の記録の観点へ
const VIEWPOINTS = {
  missing_features: "completeness",
  exceptions: "exceptions",
  non_functional: "non_functional",
  resources: "resources",
  security: "security",
} as const satisfies Record<string, UnderstandingViewpoint>;
const ASPECTS = ["missing_features", "exceptions", "non_functional", "resources", "security"] as const satisfies readonly (keyof typeof VIEWPOINTS)[];

const learnQuestion = z.object({
  id: z.string(),
  source: z.literal("ndf-ask:learn"),
  issue: z.int().positive(),
  aspect: z.enum(ASPECTS).transform((aspect) => VIEWPOINTS[aspect]),
  phase: z.enum(["requirement", "design", "pr", "retrospective"]),
  question: filled,
  // shown は、利用者の段階に合わせて NDF が直した名前。あればこれを見せる
  options: z.array(z.object({ label: filled, shown: filled.optional(), changes: filled, reason: filled })).min(2),
  // 問いを出した所のリポジトリのディレクトリ
  repo: z.string(),
});
export type LearnQuestion = z.infer<typeof learnQuestion>;

// receiver は open の結果だけが持つ。読み返し（show・list）の結果はカードにしない
const opened = z.object({ tool: z.literal("ask"), metrics: z.object({ receiver: z.string() }), items: z.tuple([learnQuestion]) });

/** ツールの結果が、出した学ぶ問いならそれを返す。形が違うものは null */
export function learnQuestionOf(result: ToolResult | null): LearnQuestion | null {
  const parsed = opened.safeParse(lastJsonOf(result));
  return parsed.success ? parsed.data.items[0] : null;
}

/** 学ぶ問いをカードで出す呼び出しの ID。同じ Issue の同じ段に出し直した問いがあれば、最後の 1 つだけにする */
export function learnCallsOf(units: readonly DisplayUnit[]): readonly string[] {
  const calls = new Map<string, string>();
  for (const block of units.flatMap((unit) => (unit.kind === "assistant" ? unit.blocks : []))) {
    if (block.type !== "tool_use" || block.name !== "Bash") continue;
    const question = learnQuestionOf(block.result);
    if (question !== null) calls.set(JSON.stringify([question.repo, question.issue, question.phase]), block.id);
  }
  return [...calls.values()];
}
