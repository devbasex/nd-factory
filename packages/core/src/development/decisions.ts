import { DECISIONS_HEADINGS, DRAFT_STATUS, NOTHING } from "@nd-factory/contracts/development/documents";
import type { ConversationLanguage } from "@nd-factory/contracts/values";

/** 決めたことの 1 行。by は決めた人で、印が無くて分からなければ null */
export type DecisionRow = { readonly text: string; readonly by: "person" | "ai" | null };

const itemsOf = (texts: readonly string[], nothing: string): string => (texts.length === 0 ? nothing : texts.map((text) => `- ${text.trim().replaceAll("\n", "\n  ")}`).join("\n"));

/** 決定の文書の、必ず持つ部分。だれが決めたか分からない行は、人の決定として渡さず「AI の案」に入れる */
export function writeDecisions(language: ConversationLanguage, decided: readonly DecisionRow[], open: readonly string[]): string {
  const textsBy = (isPerson: boolean): string[] => decided.filter(({ by }) => (by === "person") === isPerson).map(({ text }) => text);
  const sections = [
    [DECISIONS_HEADINGS.person, textsBy(true)],
    [DECISIONS_HEADINGS.ai, textsBy(false)],
    [DECISIONS_HEADINGS.open, open],
  ] as const;
  return [DRAFT_STATUS[language], ...sections.map(([heading, texts]) => `## ${heading[language]}\n\n${itemsOf(texts, NOTHING[language])}`)].join("\n\n") + "\n";
}
