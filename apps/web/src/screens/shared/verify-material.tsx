import { type ReactNode, useContext, useId, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { DetailList } from "../../ui/detail-list.tsx";
import { issueRefText, RefRepoContext } from "../../ui/github-ref.tsx";
import { FieldError } from "../../ui/text-field.tsx";
import { UrlText } from "../../ui/url-text.tsx";
import type { Approval } from "./approval-material.tsx";
import { type Decision, ReasonField, useAnswerDraft } from "./decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./form.ts";
import { useStepMarks } from "./verify-marks.ts";
import { AnswerProject } from "./shown-project.tsx";

// `ndf ask` の検証依頼の材料と答えの欄（docs/nd-factory/detail/decisions.md の「検証依頼」）。
// 書式の欄（対象・目的・理由・時間と影響・準備）・手順・戻し方を、NDF の書式の順に出す。手順は、開く所・すること・こうなれば正しい、を分けて出し、
// 印を付けながら進められる。文の中の https: の URL は、会話の Markdown と同じ開き方のリンクにする（#2601）。答えは期待どおり・期待と違う・できない（後でを含む）の 3 つ（着手の条件の無い受け入れテストの依頼は、済んだ・できないの 2 つ）で、添える文の欄には秘密の値を書かないよう案内する

export type Verify = NonNullable<NonNullable<Approval["material"]>["verify"]>;
type VerifyWord = "as_expected" | "different" | "cannot";

const ANSWER = "approvals.answer";

/** 答えの語の文言。答えた後の表示と、送る前の確認に使う */
export const VERIFY_WORD_KEYS = {
  as_expected: "screens.approvalDetail.words.as_expected",
  different: "screens.approvalDetail.words.different",
  cannot: "screens.approvalDetail.words.cannot",
} as const satisfies Record<VerifyWord, MessageKey>;

/**
 * 済んだ・できないの 2 つで答える依頼か（docs/nd-factory/human-checks.md の「人の番」）。受け入れテストで、着手の条件が無いものだけ。
 * 有無が分からない依頼（has_condition の欄が無い）は含めない
 */
export const isDoneAsk = (verify: Verify | undefined): boolean => verify?.acceptance_test_id !== undefined && verify.has_condition === false;

/** 受け入れテストの詳細で答える依頼。substituted は、要る環境の代わりに今の環境で始めたか */
export type AcceptanceAsk = { readonly substituted: boolean };

/** その依頼の、答えの語の文言。済んだは as_expected で送る。acceptance は受け入れテストの詳細で答えるときだけ渡し、OK・だめ・後でにする */
export function verifyWordKeys(verify: Verify | undefined, acceptance?: AcceptanceAsk): Record<VerifyWord, MessageKey> {
  if (isDoneAsk(verify)) return { ...VERIFY_WORD_KEYS, as_expected: "local.verify.done", cannot: "local.verify.cannot" };
  return acceptance === undefined ? VERIFY_WORD_KEYS : { as_expected: "local.verify.acceptance.ok", different: "local.verify.acceptance.bad", cannot: "local.verify.acceptance.later" };
}

/** 答えに添えた文の名前。期待どおりはメモ、期待と違うは起きたこと、できないは理由 */
export const VERIFY_NOTE_KEYS = { as_expected: "local.verify.memo", different: "local.verify.happened", cannot: "local.verify.reason" } as const satisfies Record<VerifyWord, MessageKey>;

/**
 * 検証依頼の材料。approvalId は手順の印を置く鍵。取り次ぎの資料が無ければ、対象・目的・理由・時間と影響は先に出す 5 つの並び（decision-outline.tsx）が持つので、
 * ここでは準備・手順・戻し方だけを出す（#1488）
 */
export function VerifyMaterial({ approvalId, verify, relayed = false }: { approvalId: string; verify: Verify; relayed?: boolean }) {
  const { t } = useI18n();
  const { marks, toggle } = useStepMarks(approvalId);
  const { redmine } = useContext(RefRepoContext);
  const { target } = verify;
  return (
    <div data-part="verify">
      <DetailList
        items={[
          ...(relayed
            ? [
                { name: t("local.verify.target"), value: t("local.verify.targetValue", { ref: issueRefText(Number(target.ref.slice(1)), redmine), title: target.title, version: target.version }) },
                { name: t("local.verify.purpose"), value: <UrlText text={verify.purpose} /> },
                { name: t("local.verify.whyYou"), value: <UrlText text={verify.why_you} /> },
                { name: t("local.verify.cost"), value: <UrlText text={verify.cost} /> },
              ]
            : []),
          { name: t("local.verify.preparation"), value: <UrlText text={verify.preparation} /> },
        ]}
      />
      <section data-part="verify-steps" aria-labelledby={`${approvalId}-steps`}>
        <h3 id={`${approvalId}-steps`}>{t("local.verify.steps")}</h3>
        <p className="nd-note" data-part="verify-progress">
          {t("local.verify.progress", { done: verify.steps.filter((_, i) => marks.has(i + 1)).length, total: verify.steps.length })}
        </p>
        <ol className="nd-verify-steps">
          {verify.steps.map((step, i) => {
            const n = i + 1;
            const done = marks.has(n);
            return (
              <li key={n} data-step={n} data-done={done}>
                <label className="nd-verify-mark">
                  <input type="checkbox" checked={done} onChange={() => toggle(n)} />
                  <span aria-hidden="true">{n}</span>
                  <span className="nd-visually-hidden">{t("local.verify.mark", { n })}</span>
                </label>
                <dl className="nd-verify-step">
                  <div data-line="open">
                    <dt>{t("local.verify.open")}</dt>
                    <dd>
                      <UrlText text={step.open} />
                    </dd>
                  </div>
                  <div data-line="do">
                    <dt>{t("local.verify.do")}</dt>
                    <dd>
                      <UrlText text={step.do} />
                    </dd>
                  </div>
                  <div data-line="expect">
                    <dt>{t("local.verify.expect")}</dt>
                    <dd>
                      <UrlText text={step.expect} />
                    </dd>
                  </div>
                </dl>
              </li>
            );
          })}
        </ol>
      </section>
      <DetailList items={[{ name: t("local.verify.rollback"), value: <UrlText text={verify.rollback} /> }]} />
    </div>
  );
}

/**
 * 検証依頼の答えの欄。期待どおり（済んだ）は 1 手で送る。期待と違うは違った手順と起きたことを、できないは理由を書くまで送らない。
 * extra は「質問する」などの、答えでないボタン。acceptance（受け入れテストの詳細）では、できない（後で）の理由を省け、手順が 1 つなら違った手順を選ばせない
 */
export function VerifyAnswers({ approval, verify, decision, extra, acceptance }: { approval: Approval; verify: Verify; decision: Decision; extra?: ReactNode; acceptance?: AcceptanceAsk | undefined }) {
  const { t } = useI18n();
  const id = useId();
  const wordKeys = verifyWordKeys(verify, acceptance);
  const isLater = acceptance !== undefined && !isDoneAsk(verify);
  // 開いた答え。期待どおりは欄を開かずに送る
  const [open, setOpen] = useAnswerDraft<"different" | "cannot" | null>("word", null);
  const [picked, setStep] = useAnswerDraft<number | null>("step", null);
  const isOneStep = acceptance !== undefined && verify.steps.length === 1;
  const step = isOneStep ? 1 : picked;
  const [note, setNote] = useAnswerDraft<string>("reason", "");
  const [errors, setErrors] = useState<FieldErrors>({});
  const check = { version: approval.version, material_digest: approval.material_digest };

  const send = (word: VerifyWord): void => {
    const reason = note.trim() !== "" ? note : acceptance !== undefined && word === "cannot" ? t("local.verify.laterText") : null;
    const text = reason === null ? {} : { reason };
    const values = word === "different" ? { answer: word, ...(step === null ? {} : { step }), ...text } : { answer: word, ...text };
    // 空の欄は、どの答えのどの欄が足りないかを、その答えの言葉で出す
    const missing: Record<string, MessageKey> = {
      ...(word === "different" && step === null ? { step: "local.verify.stepRequired" } : {}),
      ...(word !== "as_expected" && reason === null ? { reason: word === "different" ? "local.verify.happenedRequired" : "local.verify.reasonRequired" } : {}),
    };
    const invalid = Object.keys(missing).length > 0 ? missing : fieldErrorsOf(checkFields(ANSWER, values));
    setErrors(invalid ?? {});
    if (invalid !== null) return;
    decision.submit(values, check, [
      { name: t("screens.decision.items.answer"), value: t(wordKeys[word]) },
      ...(word === "different" ? [{ name: t("local.verify.answeredStep"), value: String(step) }] : []),
      ...(word === "as_expected" ? [] : [{ name: t(VERIFY_NOTE_KEYS[word]), value: reason ?? "" }]),
    ]);
  };
  const choose = (word: "different" | "cannot"): void => {
    setOpen(word);
    setErrors({});
  };

  return (
    <div className="nd-answers" data-answers="" data-verify-answer={open ?? ""}>
      {open === "different" && !isOneStep ? (
        <fieldset className="nd-choices" aria-describedby={errors["step"] === undefined ? undefined : `${id}-step-error`}>
          <legend>{t("local.verify.differentStep")}</legend>
          {verify.steps.map((s, i) => (
            <label key={i}>
              <input type="radio" name={`${id}-step`} value={i + 1} checked={step === i + 1} onChange={() => setStep(i + 1)} />
              {t("local.verify.stepChoice", { n: i + 1, open: s.open })}
            </label>
          ))}
          <FieldError id={`${id}-step-error`} errorKey={errors["step"]} />
        </fieldset>
      ) : null}
      {open === null ? null : (
        <>
          <ReasonField id={id} label={t(open === "cannot" && acceptance !== undefined ? "local.verify.acceptance.reason" : VERIFY_NOTE_KEYS[open])} value={note} onChange={setNote} errorKey={errors["reason"]} hint={t("local.verify.noSecrets")} />
          {open === "different" && acceptance?.substituted === true ? <p className="nd-note">{t("local.verify.acceptance.environment")}</p> : null}
          {open === "cannot" && acceptance === undefined ? (
            <p>
              <Button onClick={() => setNote(t("local.verify.laterText"))}>{t("local.verify.later")}</Button>
            </p>
          ) : null}
          <p>
            <Button variant="primary" disabled={decision.locked} onClick={() => send(open)}>
              {t(open === "different" ? (isLater ? "local.verify.acceptance.sendBad" : "local.verify.sendDifferent") : isLater ? "local.verify.acceptance.sendLater" : "local.verify.sendCannot")}
            </Button>
          </p>
        </>
      )}
      <div className="nd-answer-bar">
        <AnswerProject />
        {extra}
        <Button variant="approve" disabled={decision.locked} onClick={() => send("as_expected")}>
          {t(wordKeys.as_expected)}
        </Button>
        {isDoneAsk(verify) ? null : (
          <Button disabled={decision.locked} aria-pressed={open === "different"} onClick={() => choose("different")}>
            {t(wordKeys.different)}
          </Button>
        )}
        <Button disabled={decision.locked} aria-pressed={open === "cannot"} onClick={() => choose("cannot")}>
          {t(wordKeys.cannot)}
        </Button>
      </div>
    </div>
  );
}
