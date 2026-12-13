import { sha256 } from "./sha256.ts";

// Claude Code の問い（AskUserQuestion）の入力の読み方。手元の hook と画面が同じ関数を使い、同じ問いに同じ要約値を出す。
// hook の入力には会話ログの呼び出しの ID が無いので、問いは中身の要約値で結ぶ（docs/nd-factory/detail/machines.md の「手元の Claude Code への渡し方」）

export type LocalQuestion = { readonly question: string; readonly multiSelect: boolean; readonly options: readonly string[] };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

// 入力の形が違えば、読めた分だけを返す
export function localQuestionsOf(input: unknown): LocalQuestion[] {
  if (!isObject(input) || !Array.isArray(input["questions"])) return [];
  return input["questions"].flatMap((q: unknown): LocalQuestion[] => {
    if (!isObject(q) || typeof q["question"] !== "string") return [];
    const options = Array.isArray(q["options"]) ? q["options"].flatMap((o: unknown) => (isObject(o) && typeof o["label"] === "string" ? [o["label"]] : [])) : [];
    return [{ question: q["question"], multiSelect: q["multiSelect"] === true, options }];
  });
}

// 問いの中身の要約値（16 進の 32 字）。問いの ID の前半になる
export function localQuestionDigest(questions: readonly LocalQuestion[]): string {
  const text = JSON.stringify(questions.map((q) => [q.question, q.multiSelect, q.options]));
  return Array.from(sha256(new TextEncoder().encode(text)), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

// その問いの ID が、この中身の問いのものか
export const isQuestionOf = (questionId: string, digest: string): boolean => questionId.startsWith(`${digest}-`);
