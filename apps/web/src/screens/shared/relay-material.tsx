import { relayTargetOf } from "@nd-factory/contracts/rows/decisions";
import { type ReactNode, useId, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { useUnsaved } from "../../ui/draft.ts";
import { FieldError } from "../../ui/text-field.tsx";
import type { Approval } from "./approval-material.tsx";
import { headOf } from "./decision-head.tsx";
import { DecisionOutline } from "./decision-outline.tsx";
import { type Decision, ReasonField, useAnswerDraft } from "./decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./form.ts";
import { asksIssueFix } from "./release-designs.tsx";
import { AnswerProject } from "./shown-project.tsx";

// オーガナイザーが人へ出すときに付け直した取り次ぎの資料（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」「取り次ぎの資料の並び」、#1385・#1488）。
// どの依頼も、決めること・推す回答と理由・要点・選ぶとどうなるか・読む資料の 5 つを先に出す。取り次ぎの資料があれば、元の資料は（要求の承認を除いて）閉じた折り畳みに置き、
// 前置き（前提・課題・決めたいこと）を持つものは、並びを decision-outline.tsx の 6 つに替える（#3879）。
// 取り次ぎの資料の選択肢と記述欄で回答を受ける。取り次ぎの資料が無ければ、元の資料から同じ 5 つを組み、元の資料の残りを続けて出す

const ANSWER = "approvals.answer";
export type Relay = NonNullable<Approval["relay"]>;

/** 捌かれずに人へ出た理由の文 */
const UNHANDLED_KEYS: Partial<Record<NonNullable<Approval["triage_reason"]>, MessageKey>> = { timed_out: "local.relay.timedOut", disconnected: "local.relay.disconnected" };

/**
 * 先に出す並びと元の資料。children は 5 つと重なるものを除いた元の資料。期限を過ぎたか、PC の接続が長く切れていて出たものにはそのことを添える。titled は枠が依頼のタイトルを出しているか。
 * under は、前置きを持つ依頼の、題の下の小さな欄のすぐ下に置くもの
 */
export function RelayMaterial({ approval, titled = false, under, children }: { approval: Approval; titled?: boolean; under?: ReactNode; children: ReactNode }) {
  const { t } = useI18n();
  const unhandledKey = approval.triage_reason === null ? undefined : UNHANDLED_KEYS[approval.triage_reason];
  const unhandled = unhandledKey === undefined ? null : <p className="nd-note" data-triage={approval.triage_reason}>{t(unhandledKey)}</p>;
  const isHeaded = headOf(approval) !== null;
  return (
    <>
      {isHeaded ? null : unhandled}
      <DecisionOutline approval={approval} titled={titled} under={isHeaded ? <>{under}{unhandled}</> : null} />
      {/* 要求の承認の受け入れ条件は、承認するものそのものなので、折り畳まない（#2559） */}
      {approval.relay === null || approval.gate === "requirement" ? (
        children
      ) : (
        <details data-part="relay-original">
          <summary>{t("local.relay.original")}</summary>
          {children}
        </details>
      )}
    </>
  );
}

/**
 * 選んだ選択肢と記述から、答えの入力を作る。承認と検証依頼は選択肢の当たる語で答える。
 * 質問は、選択肢が当たる元の質問の選択肢の名前を option に、人の記述だけを reason に入れて回答する（#1489）。当たる先が元の選択肢に無い前の版の資料だけ、選択肢と記述を 1 つの文にする @internal
 */
export function valuesOf(approval: Pick<Approval, "gate" | "material">, chosen: Relay["options"][number], note: string): Record<string, unknown> {
  const written = note.trim();
  const text = written === "" ? chosen.label : `${chosen.label}\n${written}`;
  if (approval.gate === "ask") {
    const target = relayTargetOf(chosen);
    const known = approval.material?.ask?.options.some((o) => o.label === target) === true;
    return known ? { answer: "reply", option: target, ...(written === "" ? {} : { reason: written }) } : { answer: "reply", reason: text };
  }
  if (chosen.word === undefined) return { answer: "reply", reason: text };
  if (chosen.word === "approved") return { answer: "approved" };
  if (chosen.word === "as_expected") return { answer: "as_expected", ...(written === "" ? {} : { reason: written }) };
  return { answer: chosen.word, reason: text };
}

/** 取り次ぎの資料の選択肢と記述欄で答える */
export function RelayAnswers({ approval, relay, decision, extra }: { approval: Approval; relay: Relay; decision: Decision; extra?: ReactNode }) {
  const { t } = useI18n();
  const id = useId();
  const [option, setOption] = useAnswerDraft<string | null>("option", null);
  const [note, setNote] = useAnswerDraft<string>("reason", "");
  const [errors, setErrors] = useState<FieldErrors>({});
  useUnsaved(option !== null || note !== "");
  const check = { version: approval.version, material_digest: approval.material_digest };

  const send = (): void => {
    const chosen = relay.options.find((o) => o.label === option);
    const required: MessageKey = "local.relay.optionRequired";
    const values = chosen === undefined ? null : valuesOf(approval, chosen, note);
    const invalid = values === null ? { option: required } : fieldErrorsOf(checkFields(ANSWER, values));
    setErrors(invalid ?? {});
    if (invalid !== null || chosen === undefined || values === null) return;
    decision.submit(values, check, [
      { name: t("local.relay.options"), value: chosen.label },
      ...(relay.free_text ? [{ name: t("local.relay.note"), value: note || t("screens.decision.items.none") }] : []),
    ]);
  };

  return (
    <div className="nd-answers" data-answers="" data-relay-answer="">
      <fieldset className="nd-choices" aria-describedby={errors["option"] === undefined ? undefined : `${id}-option-error`}>
        <legend>{t("local.relay.options")}</legend>
        {relay.options.map((o) => (
          <label key={o.label} data-relay-option={o.label}>
            <input type="radio" name={`${id}-option`} value={o.label} checked={option === o.label} onChange={() => setOption(o.label)} />
            {/* 選ぶとどうなるかは 5 つの並びに出したので、ここには選択肢の名前だけを出す */}
            <span>{o.label === relay.recommendation.option ? `${o.label}（${t("local.ask.recommended")}）` : o.label}</span>
          </label>
        ))}
        <FieldError id={`${id}-option-error`} errorKey={errors["option"]} />
      </fieldset>
      {relay.free_text ? <ReasonField id={id} label={t("local.relay.note")} value={note} onChange={setNote} errorKey={errors["reason"]} {...(asksIssueFix(approval) ? { hint: t("screens.approvalDetail.designs.rejectHint") } : {})} /> : null}
      <div className="nd-answer-bar">
        <AnswerProject />
        {extra}
        <Button variant="primary" disabled={decision.locked} onClick={send}>
          {t("local.ask.answer")}
        </Button>
      </div>
    </div>
  );
}
