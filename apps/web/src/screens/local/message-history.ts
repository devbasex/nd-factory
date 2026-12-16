import type { ListRow } from "../../app/operations.ts";
import type { DisplayUnit } from "../../transcript/types.ts";

// 入力の履歴（docs/nd-factory/detail/local-conversation.md の「入力の履歴」）。欄と時計に触れず、並べ方とたどり方だけを決める

type SentInput = Pick<ListRow<"local_inputs.list">, "question_id" | "answers" | "interrupt" | "state" | "created_at">;

// 人が応答を止めたときに、Claude Code が人の発言の形で書く行。人が送った文ではない
const INTERRUPTED = "[Request interrupted by user";

/** この会話で人が送った文を、古い順に並べる。続けて同じ文は 1 つにまとめる */
export function sentTexts(units: readonly DisplayUnit[], inputs: readonly SentInput[]): readonly string[] {
  const sent: { text: string; at: number }[] = [];
  const delivered = new Set<string>();
  let at = 0;
  for (const unit of units) {
    if (unit.kind !== "human" || unit.text.trim() === "" || unit.text.startsWith(INTERRUPTED)) continue;
    // 時刻の無い行は、前の行と同じ時刻とみなして並びを保つ
    at = unit.at === null ? at : Date.parse(unit.at);
    sent.push({ text: unit.text, at });
    if (unit.fromScreen) delivered.add(unit.text.trim());
  }
  for (const input of inputs) {
    const text = input.answers.join("\n");
    // 渡した文は会話ログにも出るので、読み込んだ会話にあれば足さない
    if (input.question_id !== null || input.interrupt === true || (input.state === "delivered" && delivered.has(text.trim()))) continue;
    sent.push({ text, at: Date.parse(input.created_at) });
  }
  return sent
    .sort((a, b) => a.at - b.at)
    .map(({ text }) => text)
    .filter((text, i, all) => text !== all[i - 1]);
}

/** たどっている途中の履歴。texts は古い順で、最後は書きかけの文。元の文の写しなので、直しても元の文は変わらない */
export type Recall = { texts: readonly string[]; at: number };

export const startRecall = (sent: readonly string[], draft: string): Recall => ({ texts: [...sent, draft], at: sent.length });

/** 履歴をたどる前の、書きかけの文 */
export const draftOf = (recall: Recall | null): string => recall?.texts.at(-1) ?? "";

/** 1 つ前（-1）か 1 つ新しい文（1）へ移る。欄の今の文は、その場所に残す。移る先が無ければ null */
export function moveRecall({ texts, at }: Recall, current: string, by: -1 | 1): Recall | null {
  const next = at + by;
  if (next < 0 || next >= texts.length) return null;
  return { texts: texts.map((text, i) => (i === at ? current : text)), at: next };
}
