import { isQuestionOf, localQuestionDigest, type LocalQuestion } from "@nd-factory/contracts/local-question";
import { createContext, type ReactNode, useContext, useEffect, useId, useMemo, useState } from "react";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { useUnsaved } from "../../ui/draft.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "../shared/form.ts";
import type { KeptDrafts } from "./kept-draft.ts";
import { OptionDetails } from "./question-option.tsx";

// 手元の会話の問いのカードから答える欄（#400）。答えられるのは、手元で今開いている問いだけ。
// 手元の端末で先に答えた問いは、次の読み直しで開いている問いから外れ、欄が消える

export type LocalInput = ListRow<"local_inputs.list">;

/** 会話の画面が渡す、今開いている問いと、送った答えと、書き込みの入口 */
export type QuestionAnswers = {
  openQuestions: readonly string[];
  inputs: readonly LocalInput[];
  online: boolean;
  busy: boolean;
  /** 送る。確定したら onSent を呼ぶ */
  send(questionId: string, answers: readonly string[], onSent?: () => void): void;
  withdraw(inputId: string): void;
  /** 会話の入力欄に下書きを入れる。入力欄が無ければ（渡す先が止まっている）null */
  draft: ((text: string) => void) | null;
  /** この会話の書きかけの置き場。欄が外れても、戻ったときに同じ選びと文を出す（#1040） */
  kept: KeptDrafts;
};

// 会話の画面の外（読むだけの所）では、答える欄を出さない
export const QuestionAnswersContext = createContext<QuestionAnswers | null>(null);

type Draft = { picks: readonly string[]; text: string };
const EMPTY: Draft = { picks: [], text: "" };
// 複数選択の答えは、選択肢の並びの順にコンマでつなぐ（Claude Code の答えの形）
/** 残した書きかけを、問いの数と形が合うときだけ使う */
const keptOf = (value: unknown, count: number): readonly Draft[] | null =>
  Array.isArray(value) &&
  value.length === count &&
  value.every((d: Partial<Draft> | null) => typeof d?.text === "string" && Array.isArray(d.picks) && d.picks.every((pick) => typeof pick === "string"))
    ? (value as Draft[])
    : null;
const answerOf = (question: LocalQuestion, draft: Draft): string =>
  [...question.options.map((o) => o.label).filter((label) => draft.picks.includes(label)), draft.text.trim()].filter((part) => part !== "").join(", ");

const STATES = {
  pending: { tone: "pending", labelKey: "local.answer.pending" },
  claimed: { tone: "running", labelKey: "local.answer.claimed" },
  delivered: { tone: "done", labelKey: "local.answer.delivered" },
  failed: { tone: "failed", labelKey: "local.answer.failed" },
} as const;

/** 答える欄を出せる間は、読むだけの並び（children）の代わりに答える欄を出す。送った答えがあれば、その状態を添える */
export function QuestionAnswer({ questions, children }: { questions: readonly LocalQuestion[]; children: ReactNode }) {
  const { t } = useI18n();
  const answers = useContext(QuestionAnswersContext);
  const digest = useMemo(() => localQuestionDigest(questions), [questions]);
  if (answers === null || questions.length === 0) return children;
  const open = answers.openQuestions.find((id) => isQuestionOf(id, digest));
  const last = answers.inputs.filter((i) => i.question_id !== null && (open === undefined ? isQuestionOf(i.question_id, digest) : i.question_id === open)).at(-1);
  const state = last === undefined || last.state === "withdrawn" ? null : STATES[last.state];
  const answerable = open !== undefined && (state === null || last?.state === "failed");
  return (
    <div data-part="answer">
      {answerable ? null : children}
      {last === undefined || state === null ? null : (
        <>
          <p>
            <StatusBadge {...state} />
          </p>
          <p className="nd-plain">{last.answers.join("\n")}</p>
          {last.state === "pending" ? (
            <p>
              <Button needsConnection={!answers.online} disabled={answers.busy} onClick={() => answers.withdraw(last.input_id)}>
                {t("local.answer.withdraw")}
              </Button>
            </p>
          ) : null}
        </>
      )}
      {answerable ? <AnswerForm key={open} questions={questions} questionId={open} answers={answers} /> : null}
    </div>
  );
}

function AnswerForm({ questions, questionId, answers }: { questions: readonly LocalQuestion[]; questionId: string; answers: QuestionAnswers }) {
  const { t } = useI18n();
  const name = useId();
  const keptName = `answer:${questionId}`;
  const [drafts, setDrafts] = useState<readonly Draft[]>(() => keptOf(answers.kept.read(keptName), questions.length) ?? questions.map(() => EMPTY));
  const [errors, setErrors] = useState<FieldErrors>({});
  const { kept } = answers;
  useEffect(() => {
    kept.write(keptName, drafts.some((draft) => draft.picks.length > 0 || draft.text !== "") ? drafts : null);
  }, [kept, keptName, drafts]);
  // 書いた文は TextField が数える
  useUnsaved(drafts.some((draft) => draft.picks.length > 0));
  const change = (index: number, next: Draft) => setDrafts(drafts.map((draft, i) => (i === index ? next : draft)));
  const submit = () => {
    const values = { question_id: questionId, answers: questions.map((q, i) => answerOf(q, drafts[i] ?? EMPTY)) };
    const invalid = fieldErrorsOf(checkFields("local_inputs.create", values));
    setErrors(invalid ?? {});
    // 送ったら書きかけを消す。取り下げて欄が戻っても、前の選びを出さない
    if (invalid === null) answers.send(questionId, values.answers, () => kept.write(keptName, null));
  };
  const error = errors["answers"];
  return (
    <>
      {questions.map((question, i) => {
        const draft = drafts[i] ?? EMPTY;
        return (
          <fieldset key={i} className="nd-choices">
            <legend>{question.question}</legend>
            {question.header === null ? null : <p className="nd-note">{question.header}</p>}
            {question.options.map((option, j) => (
              <div key={option.label} className="nd-choice-item">
                <label>
                  <input
                    type={question.multiSelect ? "checkbox" : "radio"}
                    name={`${name}-${i}`}
                    checked={draft.picks.includes(option.label)}
                    {...(option.description === null && option.preview === null ? {} : { "aria-describedby": `${name}-${i}-${j}` })}
                    onChange={(event) => {
                      // 1 つだけ選ぶ問いでは、選んだ答えと書いた答えのどちらかだけを送る
                      if (!question.multiSelect) change(i, { picks: [option.label], text: "" });
                      else change(i, { ...draft, picks: event.target.checked ? [...draft.picks, option.label] : draft.picks.filter((pick) => pick !== option.label) });
                    }}
                  />
                  <span>{option.label}</span>
                </label>
                <OptionDetails option={option} id={`${name}-${i}-${j}`} />
              </div>
            ))}
            <TextField label={t("local.answer.text")} value={draft.text} onChange={(text) => change(i, { picks: question.multiSelect || text === "" ? draft.picks : [], text })} />
            {answers.draft === null ? null : (
              // 選ぶ前に Claude へ聞き返す。下書きを入れるだけで、問いには答えない
              <p>
                <Button onClick={() => answers.draft?.(t("local.answer.askDraft", { question: question.question }))}>{t("local.answer.ask")}</Button>
              </p>
            )}
          </fieldset>
        );
      })}
      {error === undefined ? null : (
        <p className="nd-error" role="alert">
          {t(error)}
        </p>
      )}
      <p>
        <Button variant="primary" needsConnection={!answers.online} disabled={answers.busy} onClick={submit}>
          {t("local.answer.send")}
        </Button>
      </p>
    </>
  );
}
