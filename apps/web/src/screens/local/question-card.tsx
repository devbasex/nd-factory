import { type LocalQuestion, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { useMemo } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { AssistantBlock } from "../../transcript/types.ts";
import { QuestionAnswer, UndeliveredAnswer } from "./question-answer.tsx";
import { OptionDetails } from "./question-option.tsx";

// AskUserQuestion の呼び出しを、問いの文と選択肢の枠で出す。まだ答えの無い問いは、手元で開いている間、答える欄（#400）に替わる。
// 選択肢の説明と見本も、届いたものは全部出す（#624）

type Block = Extract<AssistantBlock, { type: "tool_use" }>;

function QuestionList({ questions }: { questions: readonly LocalQuestion[] }) {
  return questions.map((q, i) => (
    <div key={i}>
      {q.header === null ? null : <p className="nd-note">{q.header}</p>}
      <p className="nd-plain">{q.question}</p>
      {q.options.length > 0 ? (
        <ul>
          {q.options.map((option, j) => (
            <li key={j}>
              <span className="nd-plain">{option.label}</span>
              <OptionDetails option={option} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  ));
}

export function QuestionCard({ block }: { block: Block }) {
  const { t } = useI18n();
  const closed = block.result !== null;
  // 失敗した結果（フックに断られたなど）は答えではない。答える先も無いので、答える欄も出さない（#3959）
  const failed = block.result?.isError === true;
  const answered = closed && !failed;
  const questions = useMemo(() => localQuestionsOf(block.input), [block.input]);
  return (
    <section className="nd-question-card" data-answered={answered} aria-label={t("local.render.question")}>
      <p className="nd-note">{t(failed ? "local.render.questionFailed" : answered ? "local.render.questionAnswered" : "local.render.questionWaiting")}</p>
      {closed ? (
        <>
          <QuestionList questions={questions} />
          <UndeliveredAnswer questions={questions} />
        </>
      ) : (
        <QuestionAnswer questions={questions}>
          <QuestionList questions={questions} />
        </QuestionAnswer>
      )}
    </section>
  );
}
