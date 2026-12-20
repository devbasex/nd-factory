import { relayTargetOf } from "@nd-factory/contracts/rows/decisions";
import { type ReactNode, useId, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { useUnsaved } from "../../ui/draft.ts";
import { FieldError } from "../../ui/text-field.tsx";
import type { Approval } from "./approval-material.tsx";
import { Evidence } from "./ask-material.tsx";
import { type Decision, ReasonField } from "./decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./form.ts";

// オーガナイザーが人へ出すときに付け直した取り次ぎの資料（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」、#1385）。
// 取り次ぎの資料があれば元の資料より先に出し、選択肢と記述欄で答えを受ける。元の資料は折り畳んで添える

const ANSWER = "approvals.answer";
export type Relay = NonNullable<Approval["relay"]>;

/** 取り次ぎの資料と、折り畳んだ元の資料。取り次ぎの資料が無ければ元の資料だけを出し、期限を過ぎて出たものにはそのことを添える */
export function RelayMaterial({ approval, children }: { approval: Approval; children: ReactNode }) {
  const { t } = useI18n();
  const { relay } = approval;
  const timedOut = approval.triage_reason === "timed_out" ? <p className="nd-note" data-triage="timed_out">{t("local.relay.timedOut")}</p> : null;
  if (relay === null) {
    return (
      <>
        {timedOut}
        {children}
      </>
    );
  }
  const recommended = relay.options.find((o) => o.label === relay.recommendation.option);
  return (
    <>
      <section data-part="relay" lang={relay.language}>
        <p className="nd-note">{t("local.relay.from")}</p>
        <h3>{relay.title}</h3>
        <p>{relay.summary}</p>
        {recommended === undefined ? null : (
          <p data-part="relay-recommendation">
            {t("local.ask.recommendation", { option: recommended.label })}: {relay.recommendation.reason}
          </p>
        )}
        {relay.evidence.length === 0 ? null : (
          <>
            <h4>{t("local.relay.evidence")}</h4>
            <Evidence evidence={relay.evidence} chosen={null} />
          </>
        )}
      </section>
      <details data-part="relay-original">
        <summary>{t("local.relay.original")}</summary>
        {children}
      </details>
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
  const [option, setOption] = useState<string | null>(null);
  const [note, setNote] = useState("");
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
            <span>
              {o.label === relay.recommendation.option ? `${o.label}（${t("local.ask.recommended")}）` : o.label}
              <br />
              <span className="nd-note">{o.description}</span>
            </span>
          </label>
        ))}
        <FieldError id={`${id}-option-error`} errorKey={errors["option"]} />
      </fieldset>
      {relay.free_text ? <ReasonField id={id} label={t("local.relay.note")} value={note} onChange={setNote} errorKey={errors["reason"]} /> : null}
      <div className="nd-answer-bar">
        {extra}
        <Button variant="primary" disabled={decision.locked} onClick={send}>
          {t("local.ask.answer")}
        </Button>
      </div>
    </div>
  );
}
