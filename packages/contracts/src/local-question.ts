import { sha256 } from "./sha256.ts";

// Claude Code の問い（AskUserQuestion）の入力の読み方。手元の hook とフロントが同じ関数を使い、同じ問いに同じ要約値を出す。
// hook の入力には会話ログの呼び出しの ID が無いので、問いは中身の要約値で結ぶ（docs/nd-factory/detail/machine-inputs.md の「答えの渡し方」）

// 選択肢ごとの説明（description）と見本（preview）は、届いたときだけ持つ（#624）。要約値には選択肢の名前だけを使う
export type LocalOption = { readonly label: string; readonly description: string | null; readonly preview: string | null };
export type LocalQuestion = { readonly question: string; readonly header: string | null; readonly multiSelect: boolean; readonly options: readonly LocalOption[] };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
// 文字でない値と空の文字は、届かなかったものとして扱う
const textOf = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

// 入力の形が違えば、読めた分だけを返す
export function localQuestionsOf(input: unknown): LocalQuestion[] {
  if (!isObject(input) || !Array.isArray(input["questions"])) return [];
  return input["questions"].flatMap((q: unknown): LocalQuestion[] => {
    if (!isObject(q) || typeof q["question"] !== "string") return [];
    const options = Array.isArray(q["options"])
      ? q["options"].flatMap((o: unknown): LocalOption[] => (isObject(o) && typeof o["label"] === "string" ? [{ label: o["label"], description: textOf(o["description"]), preview: textOf(o["preview"]) }] : []))
      : [];
    return [{ question: q["question"], header: textOf(q["header"]), multiSelect: q["multiSelect"] === true, options }];
  });
}

// 問いの中身の要約値（16 進の 32 字）。問いの ID の前半になる。説明・見本・見出しを含めない（足す前の nd ランタイムと同じ値を出す）
export function localQuestionDigest(questions: readonly LocalQuestion[]): string {
  const text = JSON.stringify(questions.map((q) => [q.question, q.multiSelect, q.options.map((o) => o.label)]));
  return Array.from(sha256(new TextEncoder().encode(text)), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

// その問いの ID が、この中身の問いのものか
export const isQuestionOf = (questionId: string, digest: string): boolean => questionId.startsWith(`${digest}-`);

// その問いが開いた時刻（UTC）。ID の後半から読み、日時に直せなければ null
export function questionOpenedAt(questionId: string): string | null {
  const opened = new Date(Number(questionId.slice(questionId.lastIndexOf("-") + 1)));
  return Number.isNaN(opened.getTime()) ? null : opened.toISOString();
}
