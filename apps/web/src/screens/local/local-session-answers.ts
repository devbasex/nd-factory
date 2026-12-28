import { useMemo } from "react";
import { useI18n } from "../../i18n/context.ts";
import { latestDraftOf } from "../../transcript/requirements-draft.ts";
import type { DisplayUnit } from "../../transcript/types.ts";
import type { SettingsAction } from "../shared/settings-action.ts";
import type { KeptDrafts } from "./kept-draft.ts";
import type { Withdraw } from "./local-session-inputs.ts";
import type { useSending } from "./local-session-sending.ts";
import type { SessionRow, TalkIds } from "./local-session-types.ts";
import type { LocalInput, QuestionAnswers } from "./question-answer.tsx";
import type { SafetyChoices } from "./safety-card.tsx";

// 会話の中のカード（問い・守りの検査・要件の案）から答える入口

type AnswersSource = {
  session: SessionRow | null;
  ids: TalkIds;
  // フロントから答えられない会話か
  refused: boolean;
  stopped: boolean;
  held: boolean;
  online: boolean;
  inputs: readonly LocalInput[];
  action: SettingsAction;
  withdraw: Withdraw;
  appendDraft: (text: string) => void;
  kept: KeptDrafts;
};

/** 問いに答える入口（answers）と、守りの検査で止まった作り方の、別の道を選ぶ入口（safetyChoices）。答えられない会話では null */
export function useTalkAnswers({ session, ids, refused, stopped, held, online, inputs, action, withdraw, appendDraft, kept }: AnswersSource) {
  const answers = useMemo<QuestionAnswers | null>(() => {
    if (session?.role !== "organizer" || refused) return null;
    return {
      // 端末のキャッシュの古い行には項目が無い
      openQuestions: session.open_questions ?? [],
      inputs,
      online,
      held,
      busy: action.busy,
      send: (questionId, values, onSent) => action.run("local_inputs.create", { question_id: questionId, answers: values }, { ids }, "local.answer.sent", onSent),
      withdraw: (inputId) => withdraw(inputId, "local.answer.withdrawn"),
      draft: stopped ? null : appendDraft,
      kept,
    };
  }, [session, inputs, online, held, action, ids, stopped, refused, kept, appendDraft]);
  // 問いに答えられる会話でだけ選べる
  const safetyChoices = useMemo<SafetyChoices | null>(() => {
    if (answers === null || stopped) return null;
    return {
      inputs,
      online,
      busy: action.busy,
      choose: (text) => action.run("local_inputs.create", { question_id: null, answers: [text] }, { ids }, "local.safety.sent"),
    };
  }, [answers, stopped, inputs, online, action, ids]);
  return { answers, safetyChoices };
}

/** まだ会話に載っていない文 */
const isWaitingText = ({ state, question_id }: LocalInput): boolean => question_id === null && (state === "pending" || state === "claimed");

type RequirementsSource = { units: readonly DisplayUnit[]; inputs: readonly LocalInput[]; online: boolean; sending: ReturnType<typeof useSending>; kept: KeptDrafts; answerable: boolean };

/** 要件の案に答える入口。直せるのは最後の案だけで、カードから送った文が会話に載るまでは、送っている途中とする */
export function useRequirementsAnswers({ units, inputs, online, sending: { sending, busy, send }, kept, answerable }: RequirementsSource) {
  const { t } = useI18n();
  const draftLeads = useMemo(() => [t("local.requirements.beginText"), t("local.requirements.talkText")], [t]);
  const latest = useMemo(() => latestDraftOf(units, draftLeads), [units, draftLeads]);
  if (!answerable) return null;
  const texts = [sending?.text, ...inputs.filter(isWaitingText).map((input) => input.answers[0])];
  return {
    latest,
    sending: texts.some((text) => draftLeads.some((lead) => text?.startsWith(lead) === true)),
    online,
    busy: busy || sending !== null,
    send: (text: string) => send(text, [], () => {}),
    kept,
  };
}
