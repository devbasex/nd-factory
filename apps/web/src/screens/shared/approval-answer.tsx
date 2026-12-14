import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { FrameState, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { DetailList } from "../../ui/detail-list.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { type Approval, GATE_KEYS, issueOf, Material } from "./approval-material.tsx";
import { type Decision, DecisionStatus, projectNameOf, ReasonField, useDecision, Waiting } from "./decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./form.ts";
import { type ScreenReadView, useScreenRead } from "./read.ts";
import { ReloadFailedNotice } from "./reload-failed.tsx";
import { useVisibleReload } from "./visible-reload.ts";

// 承認の依頼 1 件を読み、答える。承認の詳細（R6）と、会話の承認カード・承認資料のパネル（R17）が使う
// （web-screens.md の「承認の流れ」）

type Word = NonNullable<Approval["answer"]>["word"];

const ANSWER = "approvals.answer";

const WORD_KEYS: Record<Word, MessageKey> = {
  approved: "screens.approvalDetail.words.approved",
  request_changes: "screens.approvalDetail.words.request_changes",
  drop: "screens.approvalDetail.words.drop",
  rejected: "screens.approvalDetail.words.rejected",
  reply: "screens.approvalDetail.words.reply",
};

// 起票の依頼の 2 つの答えの語
const ISSUE_WORD_KEYS: Partial<Record<Word, MessageKey>> = {
  approved: "screens.approvalDetail.actions.createIssue",
  rejected: "screens.approvalDetail.actions.skipIssue",
};

const OUTCOME_KEYS = {
  destination_unregistered: "screens.approvalDetail.outcomes.destination_unregistered",
  visibility_widened: "screens.approvalDetail.outcomes.visibility_widened",
} as const;

const DELIVERY_KEYS: Record<NonNullable<Approval["delivery_reason"]>, MessageKey> = {
  answer_unavailable: "screens.approvalDetail.delivery.answer_unavailable",
  approval_changed: "screens.approvalDetail.delivery.approval_changed",
  launch_failed: "screens.approvalDetail.delivery.launch_failed",
};

/** R6 と R17 のクライアントは、どちらもこの画面の操作を持つ */
export type ApprovalClient = RouteClient<"R6">;

export type OpenApproval = { read: ScreenReadView<Approval | null>; approval: Approval | null; decision: Decision };

/** 承認の依頼を読み、答えの口を作る。projectId が分からない所（会話の横のパネル）では、読めた依頼のものを使う */
export function useApproval(o: { client: ApprovalClient; io: ScreenIo; approvalId: string; projectId?: string; returnTo: string }): OpenApproval {
  const { client, io, approvalId, projectId, returnTo } = o;
  const spec = useMemo(
    () => ({
      reads: [{ op: "approvals.get" as const, item: { approval_id: approvalId } }] as const,
      snapshot: { kind: "approval" as const, targetId: approvalId },
      ...(projectId === undefined ? {} : { projectId }),
      offline: "readable" as const,
      returnTo,
      select: (parts: Readonly<Record<string, unknown>>) => (parts["approvals.get"] ?? null) as Approval | null,
    }),
    [approvalId, projectId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  useVisibleReload(read.reload, io);
  const approval = read.kind === "rows" || read.kind === "offline" ? read.value : null;
  // 読み直しの間に書き込みの口を作り直さないよう、読めたプロジェクトを覚えておく
  const known = useRef(projectId ?? "");
  if (projectId === undefined && approval !== null) known.current = approval.project_id;
  const ids = useMemo(() => ({ approval_id: approvalId }), [approvalId]);
  const decision = useDecision({ client, io, op: ANSWER, ids, targetId: approvalId, projectId: known.current, returnTo, reload: read.reload });
  return { read, approval, decision };
}

function Heading({ approval, frame, now }: { approval: Approval; frame: FrameState; now: number }) {
  const { t } = useI18n();
  const repositories = approval.gate === "issue_request" ? [] : [...new Set([...approval.issues.map((ref) => issueOf(ref).repository), ...(approval.place === null ? [] : [approval.place.repository])])];
  return (
    <section>
      <p>
        <StatusBadge tone="waiting" labelKey={GATE_KEYS[approval.gate]} />
      </p>
      <DetailList
        items={[
          { name: t("screens.decision.items.project"), value: projectNameOf(frame, approval.project_id) },
          ...(repositories.length === 0 ? [] : [{ name: t("screens.approvalDetail.items.repository"), value: repositories.join(" ") }]),
          ...(approval.waiting_since === null ? [] : [{ name: t("screens.decision.items.waitingSince"), value: <Waiting since={approval.waiting_since} now={now} /> }]),
        ]}
      />
    </section>
  );
}

// 確定した答えが NDF へ渡らなかった理由。画面から渡せないときは、マシンの端末で打つコマンドも出す
function DeliveryFailed({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  if (approval.delivery !== "failed") return null;
  const issue = approval.issues[0];
  return (
    <div data-delivery="failed">
      <p role="alert">{t(approval.delivery_reason ? DELIVERY_KEYS[approval.delivery_reason] : "screens.approvalDetail.delivery.failed")}</p>
      {approval.delivery_reason === "answer_unavailable" && issue !== undefined ? (
        <ul>
          <li>
            {t("screens.approvalDetail.words.approved")} <code>{`ndf run ${issueOf(issue).number} --approve`}</code>
          </li>
          <li>
            {t("screens.approvalDetail.words.request_changes")} <code>{`ndf run ${issueOf(issue).number} --reject "${t("fields.approvals_answer.reason.label")}"`}</code>
          </li>
        </ul>
      ) : null}
      {approval.delivery_text ? <p>{approval.delivery_text}</p> : null}
    </div>
  );
}

function Answered({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const { answer, issue_request: request } = approval;
  if (answer === null) return null;
  const wordKey = (request === null ? undefined : ISSUE_WORD_KEYS[answer.word]) ?? WORD_KEYS[answer.word];
  const outcome = request?.outcome;
  return (
    <section data-answered="">
      <DetailList
        items={[
          { name: t("screens.decision.items.answer"), value: t(wordKey) },
          { name: t("screens.decision.items.answeredBy"), value: answer.answered_by_name },
          { name: t("screens.decision.items.answeredAt"), value: <TimeText iso={answer.answered_at} mode="absolute" /> },
          ...(answer.option === null ? [] : [{ name: t("local.ask.answeredOption"), value: answer.option }]),
          ...(answer.reason === null ? [] : [{ name: t(answer.word === "reply" ? "local.ask.note" : "fields.approvals_answer.reason.label"), value: answer.reason }]),
        ]}
      />
      {outcome !== undefined && outcome !== null && outcome.reason !== null ? <p role="status">{t(OUTCOME_KEYS[outcome.reason])}</p> : null}
    </section>
  );
}

// 答えの欄。承認は確認のダイアログなしの 1 手（決定 23）。却下は理由の欄を開く手で確認を兼ねる。
// 課題を外す操作は、lane_id のある承認にだけあり、カードには置かない。extra は「質問する」などの、答えでないボタン
// 起票の依頼は、起票しないときに添える任意の理由の欄を初めから出す
function Answers({ approval, decision, compact = false, extra }: { approval: Approval; decision: Decision; compact?: boolean; extra?: ReactNode }) {
  const { t } = useI18n();
  const [rejecting, setRejecting] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [reason, setReason] = useState("");
  // 選んだ選択肢。"" は「選ばない（文だけで答える）」、null はまだ選んでいない
  const [option, setOption] = useState<string | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const reasonId = useId();
  // 開いた理由の欄へ移す。下の方に開くので、移さないと開いたことに気づけない
  useEffect(() => {
    if (rejecting) document.getElementById(reasonId)?.focus();
  }, [rejecting, reasonId]);
  const isRequest = approval.gate === "issue_request";
  const check = { version: approval.version, material_digest: approval.material_digest };

  // 入力欄の形で検査してから確定する。sends は「新しく送る」の確認に出す内容で、理由を添えられる答えなら、空のときも「なし」と出す
  const send = (answer: Word): void => {
    const takesReason = answer === "request_changes" || answer === "rejected";
    const values = { answer, ...(takesReason && (reason !== "" || answer === "request_changes") ? { reason } : {}) };
    const invalid = fieldErrorsOf(checkFields(ANSWER, values));
    setErrors(invalid ?? {});
    if (invalid !== null) return;
    decision.submit(values, check, [
      { name: t("screens.decision.items.answer"), value: t((isRequest ? ISSUE_WORD_KEYS[answer] : undefined) ?? WORD_KEYS[answer]) },
      ...(takesReason ? [{ name: t("fields.approvals_answer.reason.label"), value: reason || t("screens.decision.items.none") }] : []),
    ]);
  };

  const reasonField = (
    <ReasonField id={reasonId} label={t("fields.approvals_answer.reason.label")} value={reason} onChange={setReason} errorKey={errors["reason"]} />
  );
  const ask = approval.material?.ask;
  if (approval.gate === "ask" && ask !== undefined) {
    // 回答は、選択肢の名前か文の少なくともどちらか。マージとリリースの承認は、承認カードでだけ受ける
    const reply = (): void => {
      const values = { answer: "reply" as const, ...(option === null || option === "" ? {} : { option }), ...(reason.trim() === "" ? {} : { reason }) };
      const invalid = option === null || (option === "" && reason.trim() === "") ? { option: "fields.approvals_answer.option.required" as const } : fieldErrorsOf(checkFields(ANSWER, values));
      setErrors(invalid ?? {});
      if (invalid !== null) return;
      decision.submit(values, check, [
        { name: t("local.ask.answeredOption"), value: option || t("screens.decision.items.none") },
        { name: t("local.ask.note"), value: reason || t("screens.decision.items.none") },
      ]);
    };
    return (
      <div className="nd-answers" data-answers="">
        <fieldset className="nd-choices" aria-describedby={errors["option"] === undefined ? undefined : `${reasonId}-option-error`}>
          <legend>{t("fields.approvals_answer.option.label")}</legend>
          {[...ask.options.map((o) => o.label), ""].map((label) => (
            <label key={label} className="nd-choice">
              <input type="radio" name={`${reasonId}-option`} value={label} checked={option === label} onChange={() => setOption(label)} />
              {label === "" ? t("local.ask.noOption") : label === ask.recommendation.option ? `${label}（${t("local.ask.recommended")}）` : label}
            </label>
          ))}
          {errors["option"] === undefined ? null : (
            <span className="nd-error" id={`${reasonId}-option-error`}>
              {t(errors["option"])}
            </span>
          )}
        </fieldset>
        <ReasonField id={reasonId} label={t("local.ask.note")} value={reason} onChange={setReason} errorKey={errors["reason"]} />
        <p className="nd-note">{t("local.ask.approvalOnly")}</p>
        <div className="nd-answer-bar">
          {extra}
          <Button variant="primary" disabled={decision.locked} onClick={reply}>
            {t("local.ask.answer")}
          </Button>
        </div>
      </div>
    );
  }
  if (isRequest) {
    return (
      <div className="nd-answers" data-answers="">
        {reasonField}
        <div className="nd-answer-bar">
          {extra}
          <Button variant="approve" disabled={decision.locked} onClick={() => send("approved")}>
            {t("screens.approvalDetail.actions.createIssue")}
          </Button>
          <Button disabled={decision.locked} onClick={() => send("rejected")}>
            {t("screens.approvalDetail.actions.skipIssue")}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="nd-answers" data-answers="">
      {rejecting ? (
        <>
          {approval.gate === "merge" ? <p className="nd-note">{t("screens.approvalDetail.effects.mergeRequestChanges")}</p> : null}
          {reasonField}
          <p>
            <Button variant="primary" disabled={decision.locked} onClick={() => send("request_changes")}>
              {t("screens.approvalDetail.actions.confirmRequestChanges")}
            </Button>
          </p>
        </>
      ) : null}
      <div className="nd-answer-bar">
        {extra}
        <Button variant="approve" disabled={decision.locked} onClick={() => send("approved")}>
          {t("screens.approvalDetail.words.approved")}
        </Button>
        <Button disabled={decision.locked} onClick={() => setRejecting(true)}>
          {t("screens.approvalDetail.words.request_changes")}
        </Button>
        {compact || approval.lane_id === null ? null : (
          <Button disabled={decision.locked} onClick={() => setDropping(true)}>
            {t("screens.approvalDetail.words.drop")}
          </Button>
        )}
      </div>
      <ConfirmDialog
        open={dropping}
        title={t("screens.approvalDetail.words.drop")}
        body={t("screens.approvalDetail.effects.drop")}
        confirmLabel={t("screens.approvalDetail.words.drop")}
        onConfirm={() => {
          setDropping(false);
          send("drop");
        }}
        onClose={() => setDropping(false)}
      />
    </div>
  );
}

/** 答えの欄と、答えた後の答え・答えた人・時刻・渡した結果 */
export function AnswerPart({ open, io, compact, extra }: { open: OpenApproval; io: ScreenIo; compact?: boolean; extra?: ReactNode }) {
  const { t } = useI18n();
  const { approval, decision } = open;
  if (approval === null) return null;
  return (
    <>
      <Answered approval={approval} />
      <DeliveryFailed approval={approval} />
      <DecisionStatus decision={decision} state={approval.state} delivery={approval.delivery} online={io.online()} />
      {/* 資料が変わったら、開いていた理由の欄を持ち越さない */}
      {approval.state !== "waiting" || decision.pending !== null ? null : approval.can_answer ? (
        <Answers key={approval.material_digest} approval={approval} decision={decision} compact={compact} extra={extra} />
      ) : (
        <p className="nd-note" role="status" data-owner-only="">
          {t("screens.approvalDetail.items.ownerOnly")}
        </p>
      )}
    </>
  );
}

/** 承認資料と答えの欄。読み込み中・読めない・端末に無いときは、その旨を出す */
export function ApprovalBody({ open, io, frame, extra }: { open: OpenApproval; io: ScreenIo; frame: FrameState; extra?: ReactNode }) {
  const { read, approval } = open;
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code="unavailable" onRetry={read.reload} />;
  if (read.kind === "notFound" || read.kind === "empty" || read.kind === "held") return <EmptyState kind="notFound" nextTo="/" />;
  if (approval === null) return <EmptyState kind="offlineNotCached" nextTo="/" />;
  return (
    <>
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      <div data-state="rows">
        <Heading approval={approval} frame={frame} now={io.clock.epochMs()} />
        <Material approval={approval} />
        <div className="nd-approval-foot">
          <AnswerPart open={open} io={io} extra={extra} />
        </div>
      </div>
    </>
  );
}
