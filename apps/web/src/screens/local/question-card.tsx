import type { ReactNode } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { AssistantBlock } from "../../transcript/types.ts";

// AskUserQuestion の呼び出しを、問いの文と選択肢だけの枠で出す。#399 は読むだけで、押せる要素を置かない。
// 答える操作は #400 が `answer` の場所へ入れる（#399 の詳細設計の「問いのカードと入力欄の置き場所」）

type Block = Extract<AssistantBlock, { type: "tool_use" }>;
type Question = { question: string; options: readonly string[] };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

// 入力の形が違えば、読めた分だけを返す
function questionsOf(input: unknown): Question[] {
  if (!isObject(input) || !Array.isArray(input["questions"])) return [];
  return input["questions"].flatMap((q: unknown): Question[] => {
    if (!isObject(q) || typeof q["question"] !== "string") return [];
    const options = Array.isArray(q["options"])
      ? q["options"].flatMap((o: unknown) => (isObject(o) && typeof o["label"] === "string" ? [o["label"]] : []))
      : [];
    return [{ question: q["question"], options }];
  });
}

export function QuestionCard({ block, answer }: { block: Block; answer: ReactNode | null }) {
  const { t } = useI18n();
  const answered = block.result !== null;
  return (
    <section className="nd-question-card" data-answered={answered} aria-label={t("local.render.question")}>
      <p className="nd-note">{answered ? t("local.render.questionAnswered") : t("local.render.questionWaiting")}</p>
      {questionsOf(block.input).map((q, i) => (
        <div key={i}>
          <p className="nd-plain">{q.question}</p>
          {q.options.length > 0 ? (
            <ul>
              {q.options.map((label, j) => (
                <li key={j} className="nd-plain">
                  {label}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ))}
      {answer}
    </section>
  );
}
