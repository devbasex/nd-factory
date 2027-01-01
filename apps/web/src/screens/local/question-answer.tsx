import { isQuestionOf, localQuestionDigest, type LocalQuestion } from "@nd-factory/contracts/local-question";
import { createContext, type ReactNode, useContext, useEffect, useId, useMemo, useState } from "react";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { useUnsaved } from "../../ui/draft.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { FieldAlert, TextField } from "../../ui/text-field.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "../shared/form.ts";
import type { KeptDrafts } from "./kept-draft.ts";
import { isHeldByDraft } from "./message-delay.ts";
import { OptionDetails } from "./question-option.tsx";
import { AnswerProject } from "../shared/shown-project.tsx";

// 手元の会話の問いのカードから答える欄（#400）。答えられるのは、手元で今開いている問いだけ。
// 手元の端末で先に答えた問いは、次の読み直しで開いている問いから外れ、欄が消える
// 2 つ以上まとめて届いた問いは 1 つずつ見せ、「1 つ戻る」で前の答えを直せる。全部に答えてから 1 回で送る。どの問いにも「おまかせ」を置く（#1811）

export type LocalInput = ListRow<"local_inputs.list">;

/** 会話のページが渡す、今開いている問いと、送った答えと、書き込みの入口 */
export type QuestionAnswers = {
  openQuestions: readonly string[];
  inputs: readonly LocalInput[];
  online: boolean;
  /** セッションの一時停止で、答えを再開まで待たせているか */
  held: boolean;
  busy: boolean;
  /** 送る。確定したら onSent を呼ぶ */
  send(questionId: string, answers: readonly string[], onSent?: () => void): void;
  withdraw(inputId: string): void;
  /** 会話の入力欄に下書きを入れる。入力欄が無ければ（渡す先が止まっている）null */
  draft: ((text: string) => void) | null;
  /** この会話の書きかけの置き場。欄が外れても、戻ったときに同じ選びと文を出す（#1040） */
  kept: KeptDrafts;
  /** 答える欄の、今の文を受ける */
  onText?: (questionId: string, texts: readonly string[]) => void;
};

// 会話のページの外（読むだけの所）では、答える欄を出さない
export const QuestionAnswersContext = createContext<QuestionAnswers | null>(null);

// delegated は「おまかせ」を選んだこと。足す前に残した書きかけには無い
type Draft = { picks: readonly string[]; text: string; delegated?: boolean };
const EMPTY: Draft = { picks: [], text: "" };
const DELEGATED: Draft = { picks: [], text: "", delegated: true };
// 複数選択の答えは、選択肢の並びの順にコンマでつなぐ（Claude Code の答えの形）
/** 残した書きかけを、問いの数と形が合うときだけ使う */
const keptOf = (value: unknown, count: number): readonly Draft[] | null =>
  Array.isArray(value) &&
  value.length === count &&
  value.every(
    (d: Partial<Draft> | null) =>
      typeof d?.text === "string" && Array.isArray(d.picks) && d.picks.every((pick) => typeof pick === "string") && (d.delegated === undefined || typeof d.delegated === "boolean"),
  )
    ? (value as Draft[])
    : null;
// 「おまかせ」は、AI が決めたものと分かる文で渡す（delegatedText）
const answerOf = (question: LocalQuestion, draft: Draft, delegatedText: string): string =>
  draft.delegated === true
    ? delegatedText
    : [...question.options.map((o) => o.label).filter((label) => draft.picks.includes(label)), draft.text.trim()].filter((part) => part !== "").join(", ");

const STATES = {
  pending: { tone: "pending", labelKey: "local.answer.pending" },
  claimed: { tone: "running", labelKey: "local.answer.claimed" },
  delivered: { tone: "done", labelKey: "local.answer.delivered" },
  failed: { tone: "failed", labelKey: "local.answer.failed" },
} as const;

/** 渡せなかった答えの理由と次にすること。理由を知らせない前の版の nd ランタイムの結果なら null */
const failedReasonOf = ({ state, cause }: LocalInput): MessageKey | null => {
  if (state !== "failed") return null;
  return cause === "question_closed" ? "local.answer.closed" : cause === "wait_expired" ? "local.answer.expired" : null;
};

/** 答えの決まった問いのカードに、渡せなかった答えとその理由を添える。端末で先に答えると、送った答えが渡らなかったことが、ほかに出ないため */
export function UndeliveredAnswer({ questions }: { questions: readonly LocalQuestion[] }) {
  const { t } = useI18n();
  const answers = useContext(QuestionAnswersContext);
  const digest = useMemo(() => localQuestionDigest(questions), [questions]);
  const last = answers?.inputs.filter((i) => i.question_id !== null && isQuestionOf(i.question_id, digest)).at(-1);
  const reason = last === undefined ? null : failedReasonOf(last);
  if (last === undefined || reason === null) return null;
  return (
    <div data-part="undelivered-answer">
      <p>
        <StatusBadge tone="failed" labelKey="local.answer.failedShort" />
      </p>
      <p className="nd-note">{t(reason)}</p>
      <p className="nd-plain">{last.answers.join("\n")}</p>
    </div>
  );
}

/** 答える欄を出せる間は、読むだけの並び（children）の代わりに答える欄を出す。送った答えがあれば、その状態を添える */
export function QuestionAnswer({ questions, children }: { questions: readonly LocalQuestion[]; children: ReactNode }) {
  const { t } = useI18n();
  const answers = useContext(QuestionAnswersContext);
  const digest = useMemo(() => localQuestionDigest(questions), [questions]);
  if (answers === null || questions.length === 0) return children;
  const open = answers.openQuestions.find((id) => isQuestionOf(id, digest));
  const last = answers.inputs.filter((i) => i.question_id !== null && (open === undefined ? isQuestionOf(i.question_id, digest) : i.question_id === open)).at(-1);
  const state = last === undefined || last.state === "withdrawn" ? null : STATES[last.state];
  const failedReason = last === undefined ? null : failedReasonOf(last);
  const answerable = open !== undefined && (state === null || last?.state === "failed");
  return (
    <div data-part="answer">
      {answerable ? null : children}
      {last === undefined || state === null ? null : (
        <>
          <p>
            <StatusBadge {...(failedReason === null ? state : { tone: state.tone, labelKey: "local.answer.failedShort" })} />
          </p>
          {failedReason === null ? null : (
            <p className="nd-note" data-part="answer-failed">
              {t(failedReason)}
            </p>
          )}
          {!answers.held && isHeldByDraft(last) ? (
            <p className="nd-note" data-part="answer-draft">
              {t("local.answer.draft")}
            </p>
          ) : null}
          {answers.held && (last.state === "pending" || last.state === "claimed") ? (
            <p className="nd-note" data-part="answer-held">
              {t("local.control.paused.held")}
            </p>
          ) : null}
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
  // 今見せている問いの番号。問いが 1 つなら 0 のまま
  const [step, setStep] = useState(0);
  const { kept, onText } = answers;
  useEffect(() => {
    kept.write(keptName, drafts.some((draft) => draft.picks.length > 0 || draft.text !== "" || draft.delegated === true) ? drafts : null);
  }, [kept, keptName, drafts]);
  useEffect(() => {
    onText?.(questionId, drafts.map((draft) => draft.text));
  }, [onText, questionId, drafts]);
  // 書いた文は TextField が数える
  useUnsaved(drafts.some((draft) => draft.picks.length > 0 || draft.delegated === true));
  const change = (index: number, next: Draft) => setDrafts(drafts.map((draft, i) => (i === index ? next : draft)));
  const delegatedText = t("local.answer.delegated");
  const answersOf = (indexes: readonly number[]) => ({ question_id: questionId, answers: indexes.map((i) => answerOf(questions[i]!, drafts[i] ?? EMPTY, delegatedText)) });
  const last = step === questions.length - 1;
  const move = (to: number) => {
    setErrors({});
    setStep(to);
  };
  // 次へ進む前に、今の問いに答えたかだけを確かめる
  const next = () => {
    const invalid = fieldErrorsOf(checkFields("local_inputs.create", answersOf([step])));
    setErrors(invalid ?? {});
    if (invalid === null) move(step + 1);
  };
  const submit = () => {
    const values = answersOf(questions.map((_, i) => i));
    const invalid = fieldErrorsOf(checkFields("local_inputs.create", values));
    setErrors(invalid ?? {});
    // 送ったら書きかけを消す。取り下げて欄が戻っても、前の選びを出さない
    if (invalid === null) answers.send(questionId, values.answers, () => kept.write(keptName, null));
  };
  const error = errors["answers"];
  const question = questions[step]!;
  const draft = drafts[step] ?? EMPTY;
  return (
    <>
      {questions.length > 1 ? (
        <p className="nd-note" data-part="question-step">
          {t("local.answer.step", { index: step + 1, total: questions.length })}
        </p>
      ) : null}
      <fieldset key={step} className="nd-choices">
        <legend>{question.question}</legend>
        {question.header === null ? null : <p className="nd-note">{question.header}</p>}
        {question.options.map((option, j) => (
          <div key={option.label} className="nd-choice-item">
            <label>
              <input
                type={question.multiSelect ? "checkbox" : "radio"}
                name={`${name}-${step}`}
                checked={draft.picks.includes(option.label)}
                {...(option.description === null && option.preview === null ? {} : { "aria-describedby": `${name}-${step}-${j}` })}
                onChange={(event) => {
                  // 1 つだけ選ぶ問いでは、選んだ答えと書いた答えのどちらかだけを送る
                  if (!question.multiSelect) change(step, { picks: [option.label], text: "" });
                  else change(step, { text: draft.text, picks: event.target.checked ? [...draft.picks, option.label] : draft.picks.filter((pick) => pick !== option.label) });
                }}
              />
              <span>{option.label}</span>
            </label>
            <OptionDetails option={option} id={`${name}-${step}-${j}`} />
          </div>
        ))}
        {/* 「おまかせ」は、選んだ答えとも書いた答えとも一緒に送らない */}
        <div className="nd-choice-item">
          <label>
            <input
              type={question.multiSelect ? "checkbox" : "radio"}
              name={`${name}-${step}`}
              checked={draft.delegated === true}
              onChange={(event) => change(step, event.target.checked ? DELEGATED : EMPTY)}
            />
            <span>{t("local.answer.delegate")}</span>
          </label>
        </div>
        <TextField label={t("local.answer.text")} value={draft.text} onChange={(text) => change(step, { picks: question.multiSelect || text === "" ? draft.picks : [], text })} />
        {answers.draft === null ? null : (
          // 選ぶ前に Claude へ聞き返す。下書きを入れるだけで、問いには答えない
          <p>
            <Button onClick={() => answers.draft?.(t("local.answer.askDraft", { question: question.question }))}>{t("local.answer.ask")}</Button>
          </p>
        )}
      </fieldset>
      <FieldAlert errorKey={error} />
      <AnswerProject />
      <p>
        {step > 0 ? <Button onClick={() => move(step - 1)}>{t("local.answer.back")}</Button> : null}
        {last ? (
          <Button variant="primary" needsConnection={!answers.online} disabled={answers.busy} onClick={submit}>
            {t("local.answer.send")}
          </Button>
        ) : (
          <Button variant="primary" onClick={next}>
            {t("local.answer.next")}
          </Button>
        )}
      </p>
    </>
  );
}
