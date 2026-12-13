import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { useMemo, useState } from "react";
import { useLocation } from "react-router";
import type { FrameState, RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { DocumentBody } from "../ui/document-body.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { type Decision, DecisionStatus, projectNameOf, ReasonField, SprintLink, useDecision, Waiting } from "./shared/decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { useScreenRead } from "./shared/read.ts";
import { ReloadFailedNotice } from "./shared/reload-failed.tsx";
import { useVisibleReload } from "./shared/visible-reload.ts";

// R7 問い。本文と選択肢を読み、答えを確定する（web-screens.md の「承認の流れ」）

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "questions.get" }>;
type Question = Extract<ResultOf<GetOp>, { ok: true }>["item"];

const ANSWER = "questions.answer";

// 区分の値は NDF のもの（decisions.md の「区分が、だれが答えられるかを決める」）。プロジェクトが足した区分は値をそのまま出す
const CATEGORY_KEYS: Readonly<Record<string, MessageKey>> = {
  "ndf-ask:irreversible": "screens.question.categories.irreversible",
  "ndf-ask:cost": "screens.question.categories.cost",
  "ndf-ask:legal": "screens.question.categories.legal",
  "ndf-ask:human-action": "screens.question.categories.humanAction",
};

function Heading({ question, frame, now }: { question: Question; frame: FrameState; now: number }) {
  const { t } = useI18n();
  const key = CATEGORY_KEYS[question.category];
  const items = [
    { name: t("screens.decision.items.project"), value: projectNameOf(frame, question.project_id) },
    ...(question.sprint_id === null
      ? []
      : [{ name: t("screens.question.items.sprint"), value: <SprintLink projectId={question.project_id} sprintId={question.sprint_id} /> }]),
    ...(question.lane_id === null ? [] : [{ name: t("screens.question.items.lane"), value: question.lane_id }]),
    ...(question.waiting_since === null
      ? []
      : [{ name: t("screens.decision.items.waitingSince"), value: <Waiting since={question.waiting_since} now={now} /> }]),
  ];
  return (
    <section>
      <p>
        {key === undefined ? <span className="nd-badge">{question.category}</span> : <StatusBadge tone="waiting" labelKey={key} />}{" "}
        {question.human_only ? <StatusBadge tone="neutral" labelKey="screens.question.items.humanOnly" /> : null}
      </p>
      <DetailList items={items} />
    </section>
  );
}

function Answered({ question }: { question: Question }) {
  const { t } = useI18n();
  const { answer } = question;
  if (answer === null) return null;
  const chosen = answer.choice_id === null ? null : (question.options.find((o) => o.key === answer.choice_id)?.label ?? answer.choice_id);
  return (
    <section data-answered="">
      <DetailList
        items={[
          ...(chosen === null ? [] : [{ name: t("screens.decision.items.answer"), value: chosen }]),
          ...(answer.text === null ? [] : [{ name: t("fields.questions_answer.text.label"), value: answer.text }]),
          { name: t("screens.decision.items.answeredBy"), value: answer.answered_by_name },
          { name: t("screens.decision.items.answeredAt"), value: <TimeText iso={answer.answered_at} mode="absolute" /> },
        ]}
      />
    </section>
  );
}

// 答えの欄。選択肢はどれも前もって選ばない。添える文は、選択肢が無い問いでは答えの本文になる
function Answers({ question, decision }: { question: Question; decision: Decision }) {
  const { t } = useI18n();
  const [choice, setChoice] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const hasOptions = question.options.length > 0;
  const submit = () => {
    const values = hasOptions
      ? { mode: "choice", ...(choice === null ? {} : { choice_id: choice }), ...(text === "" ? {} : { reason: text }) }
      : { mode: "text", text };
    const invalid = fieldErrorsOf(checkFields(ANSWER, values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    // 「新しく送る」の確認に出す内容
    const chosen = question.options.find((o) => o.key === choice)?.label ?? "";
    decision.submit(
      values,
      { version: question.version },
      hasOptions
        ? [
            { name: t("screens.decision.items.answer"), value: chosen },
            { name: t("fields.questions_answer.reason.label"), value: text || t("screens.decision.items.none") },
          ]
        : [{ name: t("fields.questions_answer.text.label"), value: text }],
    );
  };
  const choiceError = errors["choice_id"];
  return (
    <div className="nd-answers" data-answers="">
      {hasOptions ? (
        <fieldset className="nd-choices" aria-describedby={choiceError === undefined ? undefined : "nd-question-choice-error"}>
          <legend>{t("fields.questions_answer.choice_id.label")}</legend>
          {question.options.map((option) => (
            <label key={option.key} className="nd-choice" data-option="">
              <input type="radio" name="nd-question-choice" value={option.key} checked={choice === option.key} onChange={() => setChoice(option.key)} />
              <span>
                <span>{option.label}</span>{" "}
                {option.key === question.recommended ? <StatusBadge tone="done" labelKey="screens.question.items.recommended" /> : null}
                <span className="nd-note">{option.description}</span>
              </span>
            </label>
          ))}
          {choiceError === undefined ? null : (
            <span className="nd-error" id="nd-question-choice-error">
              {t(choiceError)}
            </span>
          )}
        </fieldset>
      ) : null}
      <ReasonField
        id="nd-question-text"
        label={t(hasOptions ? "fields.questions_answer.reason.label" : "fields.questions_answer.text.label")}
        value={text}
        onChange={setText}
        errorKey={errors[hasOptions ? "reason" : "text"]}
      />
      <div className="nd-answer-bar">
        <Button variant="primary" disabled={decision.locked} onClick={submit}>
          {t("screens.question.actions.answer")}
        </Button>
      </div>
    </div>
  );
}

export function QuestionScreen({ client, io, frame, params }: RouteScreenProps<"R7">) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
  const questionId = params["questionId"] ?? "";
  const projectId = params["projectId"] ?? "";
  const spec = useMemo(
    () => ({
      reads: [{ op: "questions.get" as const, item: { question_id: questionId } }] as const,
      snapshot: { kind: "question" as const, targetId: questionId },
      projectId,
      offline: "readable" as const,
      returnTo,
      select: (parts: Readonly<Record<string, unknown>>) => (parts["questions.get"] ?? null) as Question | null,
    }),
    [questionId, projectId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  useVisibleReload(read.reload, io);
  const ids = useMemo(() => ({ question_id: questionId }), [questionId]);
  const decision = useDecision({ client, io, op: ANSWER, ids, targetId: questionId, projectId, returnTo, reload: read.reload });
  const question = read.kind === "rows" || read.kind === "offline" ? read.value : null;

  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "empty" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (question === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else {
    body = (
      <div data-state="rows">
        <Heading question={question} frame={frame} now={io.clock.epochMs()} />
        <section aria-label={t("screens.question.items.question")}>
          <h2>{question.title}</h2>
          <DocumentBody markdown={question.body} links="app-or-https" />
          {question.background === null ? null : (
            <>
              <h3>{t("screens.question.items.background")}</h3>
              <DocumentBody markdown={question.background} links="app-or-https" />
            </>
          )}
        </section>
        <Answered question={question} />
        <DecisionStatus decision={decision} state={question.state} delivery={question.delivery} online={io.online()} />
        {question.state === "waiting" && decision.pending === null ? (
          <Answers key={question.version} question={question} decision={decision} />
        ) : null}
      </div>
    );
  }
  return (
    <>
      <TopBar title={t("routes.question.title")} />
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      {body}
    </>
  );
}
