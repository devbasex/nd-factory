import { APPROVAL_CATEGORIES } from "@nd-factory/contracts/rows/decisions";
import { type ReactNode, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import type { FrameState, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { closeNotices } from "../../sw/close-notices.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { CopyButton } from "../../ui/copy-button.tsx";
import { useUnsaved } from "../../ui/draft.ts";
import { DetailList, type DetailListProps } from "../../ui/detail-list.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { FieldError } from "../../ui/text-field.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { approvalKey, twinsOf } from "../frame/bell-items.ts";
import { sameApprovalKey } from "../frame/same-approval.ts";
import { type KeptDrafts, keptDrafts, NO_KEPT_DRAFTS } from "../local/kept-draft.ts";
import { SessionFeedContext, useIsHeld } from "../local/session-feed.ts";
import { UnconfirmedReasons } from "./approval-unconfirmed.tsx";
import { questionIdOf } from "./approval-ask.tsx";
import { HoldBadge, HoldNext, holdReasonKey } from "./approval-hold.tsx";
import { type Approval, CATEGORY_KEYS, GATE_KEYS, issueOf, Material } from "./approval-material.tsx";
import { type Decision, DecisionStatus, forgetAnswerDraft, KeptAnswerContext, projectNameOf, ReasonField, useAnswerDraft, useDecision, Waiting, WaitingFor } from "./decision.tsx";
import { headOf } from "./decision-head.tsx";
import { DesignImageContext, type DesignImageLoader, designImageLoader } from "./design-material.tsx";
import { DetailMarksContext } from "./detail-marks.ts";
import { DeveloperMark } from "./developer-mark.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./form.ts";
import { KeptText } from "./kept-text.tsx";
import { type ScreenReadView, useScreenRead } from "./read.ts";
import { ReloadFailedNotice } from "./reload-failed.tsx";
import { RelayAnswers, RelayMaterial } from "./relay-material.tsx";
import { asksIssueFix } from "./release-designs.tsx";
import { isRestartAsk, RestartAnswers, type RestartAsk } from "./restart-ask.tsx";
import { type AcceptanceAsk, VERIFY_NOTE_KEYS, VERIFY_WORD_KEYS, VerifyAnswers, verifyWordKeys } from "./verify-material.tsx";
import { type AnswerHold, useAnswerHold } from "./session-halt.tsx";
import { AnswerProject } from "./shown-project.tsx";
import { useShownReload } from "./visible-reload.ts";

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
  ...VERIFY_WORD_KEYS,
};

/** 承認の答えの語の文言。設計の承認で承認しない答えは、直した設計がもう一度届くので「変更要求」と呼ぶ（#2697） */
const wordKeyOf = (gate: Approval["gate"], word: Word): MessageKey => (gate === "design" && word === "request_changes" ? "screens.approvalDetail.words.design_changes" : WORD_KEYS[word]);

/** 答えに添えた文の名前。回答は回答の文、検証依頼は答えごとの名前、ほかは理由 */
const noteKeyOf = (word: Word): MessageKey => (word === "reply" ? "local.ask.note" : word === "as_expected" || word === "different" || word === "cannot" ? VERIFY_NOTE_KEYS[word] : "fields.approvals_answer.reason.label");

type Translate = ReturnType<typeof useI18n>["t"];

/**
 * 答えの中身（答えの語・選んだ選択肢・手順の番号・添えた文）を、項目の名前と値で並べる。内部の値（reply など）は出さない。
 * 答え済みの依頼の表示と、保留の件の一覧（held-list.tsx）が使う。wordKey は答えの語の文言を差し替えるとき（起票の依頼）に渡す
 */
export function answerItems(
  t: Translate,
  answer: { word: string; option?: string | null | undefined; step?: number | null | undefined; reason?: string | null | undefined },
  wordKey?: MessageKey,
): DetailListProps["items"] {
  const word = answer.word as Word;
  const key = wordKey ?? (Object.hasOwn(WORD_KEYS, word) ? WORD_KEYS[word] : undefined);
  return [
    ...(key === undefined ? [] : [{ name: t("screens.decision.items.answer"), value: t(key) }]),
    ...(answer.option == null ? [] : [{ name: t("local.ask.answeredOption"), value: answer.option }]),
    // 前の版が端末に残した写しには step が無い
    ...(answer.step == null ? [] : [{ name: t("local.verify.answeredStep"), value: String(answer.step) }]),
    ...(answer.reason == null ? [] : [{ name: t(noteKeyOf(word)), value: answer.reason }]),
  ];
}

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

/** R6 と R17 のクライアントは、どちらもこのページの操作を持つ */
export type ApprovalClient = RouteClient<"R6">;

export type OpenApproval = { read: ScreenReadView<Approval | null>; approval: Approval | null; decision: Decision; loadImage: DesignImageLoader; twins: number };

/** 承認の依頼を読み、答えの口を作る。同じ承認を待つほかの依頼（twins はその件数）へも、同じ答えを届ける。projectId が分からない所（会話の横のパネル）では、読めた依頼のものを使う。onSettled は、開いている間に答えが確定したときに呼ぶ */
export function useApproval(o: { client: ApprovalClient; io: ScreenIo; approvalId: string; projectId?: string; returnTo: string; onSettled?: () => void }): OpenApproval {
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
  useShownReload(read.reload, io);
  const approval = read.kind === "rows" || read.kind === "offline" ? read.value : null;
  // 読み直しの間に書き込みの口を作り直さないよう、読めたプロジェクトを覚えておく
  const known = useRef(projectId ?? "");
  if (projectId === undefined && approval !== null) known.current = approval.project_id;
  const ids = useMemo(() => ({ approval_id: approvalId }), [approvalId]);
  const marks = useContext(DetailMarksContext);
  const onConfirmed = () => marks.answered(approvalKey(approvalId), approvalId);
  // 端末の写しを先に出している間は、今の様子がまだ分からない
  const current = read.kind === "offline" || (read.kind === "rows" && !read.stale) ? approval : null;
  useEffect(() => {
    if (current === null) return;
    const isSettled = current.state !== "waiting";
    marks.opened(approvalKey(approvalId), isSettled);
    marks.settled(approvalKey(approvalId), isSettled ? current : null);
  }, [marks, approvalId, current]);
  // 開いている間に待ちが解けたら、一覧・入口の件数・会話からも消えるように、枠の一覧を読み直す
  const { reload: reloadFeed, bell } = useContext(SessionFeedContext);
  // 鍵は、今見せている資料の要約値を含む。資料の違う依頼へは届かない
  const twins = twinsOf(bell, approval === null ? null : sameApprovalKey(approval), approvalId).map((twin) => ({ ids: { approval_id: twin.approvalId }, targetId: twin.approvalId, version: twin.version }));
  const decision = useDecision({ client, io, op: ANSWER, ids, targetId: approvalId, projectId: known.current, returnTo, reload: read.reload, twins, onConfirmed });
  const settled = useRef({ waited: false, run: () => {} });
  settled.current.run = () => {
    reloadFeed();
    o.onSettled?.();
  };
  const state = approval?.state ?? null;
  useEffect(() => {
    // 答えた・取り下げられた依頼の通知は、もう押しても答えられないので閉じる
    if (state !== null && state !== "waiting") void closeNotices(approvalId);
  }, [state, approvalId]);
  useEffect(() => {
    if (state === "waiting") settled.current.waited = true;
    else if (state !== null && settled.current.waited) {
      settled.current.waited = false;
      settled.current.run();
    }
  }, [state]);
  const loadImage = useMemo(() => designImageLoader(client), [client]);
  return { read, approval, decision, loadImage, twins: twins.length };
}

export const repositoriesOf = ({ gate, issues, place }: { gate: Approval["gate"]; issues: readonly string[]; place: { repository: string } | null }): string[] => (gate === "issue_request" ? [] : [...new Set([...issues.map((ref) => issueOf(ref).repository), ...(place === null ? [] : [place.repository])])]);

/** 前置きを持つ依頼の、題の下の小さな欄のすぐ下の 1 行。区分は、種類の名前と違うときだけ添える */
function PlaceLine({ approval, frame, now }: { approval: Approval; frame: FrameState; now: number }) {
  const { t } = useI18n();
  const category = APPROVAL_CATEGORIES[approval.gate];
  const categoryName = category === null ? null : t(CATEGORY_KEYS[category]);
  const names = [...(categoryName === null || categoryName === t(GATE_KEYS[approval.gate]) ? [] : [categoryName]), projectNameOf(frame, approval.project_id), ...repositoriesOf(approval)];
  return (
    <p className="nd-note" data-part="place">
      {names.join(" · ")}
      {approval.waiting_since === null ? null : (
        <>
          {" · "}
          <WaitingFor since={approval.waiting_since} now={now} />
        </>
      )}
    </p>
  );
}

function Heading({ approval, frame, now }: { approval: Approval; frame: FrameState; now: number }) {
  const { t } = useI18n();
  const repositories = repositoriesOf(approval);
  // 承認の区分（要求の承認・設計の承認・リリースの承認）。区分に当たらない依頼（質問・検証依頼など）は承認と呼ばず、区分の行を出さない
  const category = APPROVAL_CATEGORIES[approval.gate];
  const questionId = questionIdOf(approval);
  return (
    <section>
      <p>
        <StatusBadge tone="waiting" labelKey={GATE_KEYS[approval.gate]} />
      </p>
      <DetailList
        items={[
          ...(category === null ? [] : [{ name: t("screens.approvalDetail.items.category"), value: <span data-category={category}>{t(CATEGORY_KEYS[category])}</span> }]),
          { name: t("screens.decision.items.project"), value: projectNameOf(frame, approval.project_id) },
          ...(repositories.length === 0 ? [] : [{ name: t("screens.approvalDetail.items.repository"), value: repositories.join(" ") }]),
          ...(approval.waiting_since === null ? [] : [{ name: t("screens.decision.items.waitingSince"), value: <Waiting since={approval.waiting_since} now={now} /> }]),
          ...(questionId === null ? [] : [{ name: t("screens.approvalDetail.items.questionId"), value: <CopyButton text={questionId} shown={questionId} labelKey="screens.approvalDetail.copyQuestionId" values={{ id: questionId }} /> }]),
        ]}
      />
    </section>
  );
}

// 確定した答えが NDF へ渡らなかった理由。フロントから渡せないときは、マシンの端末で打つコマンドも出す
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
            {t(wordKeyOf(approval.gate, "request_changes"))} <code>{`ndf run ${issueOf(issue).number} --reject "${t("fields.approvals_answer.reason.label")}"`}</code>
          </li>
        </ul>
      ) : null}
      {approval.delivery_text ? <p>{approval.delivery_text}</p> : null}
    </div>
  );
}

/** 確定した答えの語の文言 */
export const answerWordKey = ({ gate, issue_request, material }: Approval, word: Word, acceptance?: AcceptanceAsk): MessageKey =>
  (issue_request === null ? undefined : ISSUE_WORD_KEYS[word]) ?? { ...WORD_KEYS, request_changes: wordKeyOf(gate, "request_changes"), ...verifyWordKeys(material?.verify, acceptance) }[word];

function Answered({ approval, acceptance }: { approval: Approval; acceptance: AcceptanceAsk | undefined }) {
  const { t } = useI18n();
  const { answer, issue_request: request } = approval;
  if (answer === null) return null;
  const wordKey = answerWordKey(approval, answer.word, acceptance);
  const outcome = request?.outcome;
  const [word, ...rest] = answerItems(t, answer, wordKey);
  return (
    <section data-answered="">
      <DetailList
        items={[
          word!,
          {
            name: t("screens.decision.items.answeredBy"),
            value: (
              <>
                {answer.answered_by_name} <DeveloperMark mark={answer.developer_mode} />
              </>
            ),
          },
          { name: t("screens.decision.items.answeredAt"), value: <TimeText iso={answer.answered_at} mode="absolute" /> },
          ...rest,
        ]}
      />
      {outcome !== undefined && outcome !== null && outcome.reason !== null ? <p role="status">{t(OUTCOME_KEYS[outcome.reason])}</p> : null}
    </section>
  );
}

// 答えの欄。承認は確認のダイアログなしの 1 手（決定 23）。却下は理由の欄を開く手で確認を兼ねる。extra は「質問する」などの、答えでないボタン
// 起票の依頼は、起票しないときに添える任意の理由の欄を初めから出す。restart は、会話から頼まれた再起動を送る口（送れないページでは無い）
function Answers({ approval, decision, extra, restart, io, acceptance }: { approval: Approval; decision: Decision; extra?: ReactNode; restart?: RestartAsk | undefined; io: ScreenIo; acceptance: AcceptanceAsk | undefined }) {
  const { t } = useI18n();
  const [rejecting, setRejecting] = useAnswerDraft<boolean>("rejecting", false);
  const [reason, setReason] = useAnswerDraft<string>("reason", "");
  // 選んだ選択肢。"" は「選ばない（文だけで答える）」、null はまだ選んでいない
  const [option, setOption] = useAnswerDraft<string | null>("option", null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const reasonId = useId();
  useUnsaved(option !== null);
  // 開いた理由の欄へ移す。下の方に開くので、移さないと開いたことに気づけない
  useEffect(() => {
    if (rejecting) document.getElementById(reasonId)?.focus();
  }, [rejecting, reasonId]);
  const isRequest = approval.gate === "issue_request";
  const isDesign = approval.gate === "design";
  const reasonKey: MessageKey = isDesign ? "screens.approvalDetail.designs.reason" : "fields.approvals_answer.reason.label";
  const check = { version: approval.version, material_digest: approval.material_digest };

  // 入力欄の形で検査してから確定する。sends は「新しく送る」の確認に出す内容で、理由を添えられる答えなら、空のときも「なし」と出す
  const send = (answer: Word): void => {
    const takesReason = answer === "request_changes" || answer === "rejected";
    const values = { answer, ...(takesReason && (reason !== "" || answer === "request_changes") ? { reason } : {}) };
    const invalid = fieldErrorsOf(checkFields(ANSWER, values));
    setErrors(invalid ?? {});
    if (invalid !== null) return;
    decision.submit(values, check, [
      { name: t("screens.decision.items.answer"), value: t((isRequest ? ISSUE_WORD_KEYS[answer] : undefined) ?? wordKeyOf(approval.gate, answer)) },
      ...(takesReason ? [{ name: t(reasonKey), value: reason || t("screens.decision.items.none") }] : []),
    ]);
  };

  const reasonError = isDesign && errors["reason"] === "fields.approvals_answer.reason.required" ? "screens.approvalDetail.designs.reasonRequired" : errors["reason"];
  const reasonField = (
    <ReasonField id={reasonId} label={t(reasonKey)} value={reason} onChange={setReason} errorKey={reasonError} {...(asksIssueFix(approval) ? { hint: t("screens.approvalDetail.designs.rejectHint") } : {})} />
  );
  // 会話から頼まれた再起動は、「再起動」と「再起動しない」だけで答える。押すまで止めない
  if (restart !== undefined && isRestartAsk(approval)) return <RestartAnswers approval={approval} decision={decision} restart={restart} io={io} extra={extra} />;
  const verify = approval.material?.verify;
  // 検証依頼は、取り次ぎの資料があっても、いつも 3 つの答えの語で答える。資料の選択肢は「期待と違う」を持てない（#3970）
  if (approval.gate === "verify" && verify !== undefined) return <VerifyAnswers approval={approval} verify={verify} decision={decision} extra={extra} acceptance={acceptance} />;
  // オーガナイザーが付け直した取り次ぎの資料があれば、その選択肢と記述欄で答える（#1385）
  if (approval.relay !== null) return <RelayAnswers approval={approval} relay={approval.relay} decision={decision} extra={extra} />;
  // 材料の無い検証依頼（届かない形）には、答えの欄を出さない
  if (approval.gate === "verify") return null;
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
            <label key={label}>
              <input type="radio" name={`${reasonId}-option`} value={label} checked={option === label} onChange={() => setOption(label)} />
              {label === "" ? t("local.ask.noOption") : label === ask.recommendation.option ? `${label}（${t("local.ask.recommended")}）` : label}
            </label>
          ))}
          <FieldError id={`${reasonId}-option-error`} errorKey={errors["option"]} />
        </fieldset>
        <ReasonField id={reasonId} label={t("local.ask.note")} value={reason} onChange={setReason} errorKey={errors["reason"]} />
        <p className="nd-note">{t("local.ask.approvalOnly")}</p>
        <div className="nd-answer-bar">
          <AnswerProject />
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
          <AnswerProject />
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
          {isDesign ? <p className="nd-note">{t("screens.approvalDetail.effects.designRequestChanges")}</p> : null}
          {reasonField}
          <AnswerProject />
          <p>
            <Button variant="primary" disabled={decision.locked} onClick={() => send("request_changes")}>
              {t(isDesign ? "screens.approvalDetail.actions.confirmDesignChanges" : "screens.approvalDetail.actions.confirmRequestChanges")}
            </Button>
          </p>
        </>
      ) : null}
      <div className="nd-answer-bar">
        <AnswerProject />
        {extra}
        <Button variant="approve" disabled={decision.locked} onClick={() => send("approved")}>
          {t("screens.approvalDetail.words.approved")}
        </Button>
        <Button disabled={decision.locked} onClick={() => setRejecting(true)}>
          {t(wordKeyOf(approval.gate, "request_changes"))}
        </Button>
      </div>
    </div>
  );
}

// 答えられない理由の文。前の版が端末に残した写しは理由を持たないので、持ち主かどうかの文にする
const CANNOT_ANSWER_KEYS = {
  not_waiting: "screens.approvalDetail.items.notWaiting",
  replaced: "screens.approvalDetail.items.replaced",
  unconfirmed: "screens.approvalDetail.items.unconfirmed",
  not_owner: "screens.approvalDetail.items.ownerOnly",
} as const satisfies Record<NonNullable<Approval["cannot_answer_reason"]>, MessageKey>;

const reasonTexts = (reason: unknown): readonly string[] => (typeof reason === "string" ? [reason] : []);

/** 依頼の書きかけの置き場。資料が変わったら書きかけを引き継がないよう、資料ごとに分ける */
export const answerDrafts = (owner: string | null, approvalId: string, digest: string): KeptDrafts => keptDrafts(window.sessionStorage, owner, `${approvalId}/${digest}`);

/** 確定した答えを、セッションの実行へまだ渡し終えていないか */
const isUndelivered = ({ state, delivery }: Approval): boolean => state === "answered" && (delivery === "pending" || delivery === "delivering");

/** 答えの欄と、答えた後の答え・答えた人・時刻・渡した結果。acceptance は、受け入れテストの詳細で答えるときだけ渡す */
export function AnswerPart({ open, io, extra, restart, acceptance }: { open: OpenApproval; io: ScreenIo; extra?: ReactNode; restart?: RestartAsk | undefined; acceptance?: AcceptanceAsk }) {
  const { t } = useI18n();
  const { approval, decision } = open;
  const isPaused = useIsHeld(approval?.place ?? null);
  const hold = useAnswerHold(approval?.place ?? null, io);
  const held: AnswerHold | null = isPaused ? { by: "paused" } : hold;
  const owner = io.auth.current()?.userId ?? null;
  const digest = approval?.material_digest ?? null;
  const settled = approval !== null && approval.state !== "waiting";
  const approvalId = approval?.approval_id ?? null;
  const kept = useMemo(() => (approvalId === null || digest === null ? NO_KEPT_DRAFTS : answerDrafts(owner, approvalId, digest)), [owner, approvalId, digest]);
  const marks = useContext(DetailMarksContext);
  // 理由の文を、欄が外れた後も読めるように印にも書く
  const marked = useMemo(
    (): KeptDrafts => ({
      read: kept.read,
      write(name, value) {
        kept.write(name, value);
        if (name === "reason" && approvalId !== null) marks.wrote(approvalKey(approvalId), approvalId, reasonTexts(value));
      },
    }),
    [kept, marks, approvalId],
  );
  useEffect(() => {
    if (approvalId === null) return;
    const key = approvalKey(approvalId);
    // 済んだ後は、開いている間に書いた印を残す。印が無ければ（ページの読み直しなど）、消す前の置き場から写す
    if (!settled || !marks.of(key).answers.has(approvalId)) marks.wrote(key, approvalId, reasonTexts(kept.read("reason")));
    if (settled) forgetAnswerDraft(kept);
  }, [settled, kept, marks, approvalId]);
  if (approval === null) return null;
  return (
    <KeptAnswerContext value={marked}>
      <Answered approval={approval} acceptance={acceptance} />
      <DeliveryFailed approval={approval} />
      <DecisionStatus decision={decision} state={approval.state} delivery={approval.delivery} held={held} online={io.online()} />
      {settled ? <KeptText detailKey={approvalKey(approval.approval_id)} hides={(_id, text) => text.trim() === approval.answer?.reason?.trim()} /> : null}
      {/* 資料が変わったら、開いていた理由の欄を持ち越さない */}
      {approval.state !== "waiting" || decision.pending !== null ? null : approval.hold != null ? (
        <div role="status" data-hold={approval.hold.reason}>
          <p>
            <HoldBadge hold={approval.hold} /> {t(holdReasonKey(approval.hold))}
          </p>
          <HoldNext hold={approval.hold} projectId={approval.project_id} />
        </div>
      ) : approval.can_answer ? (
        <>
          {open.twins > 0 ? (
            <p className="nd-note" data-part="twins">
              {t("screens.approvalDetail.items.sharedAnswer", { count: open.twins })}
            </p>
          ) : null}
          <Answers key={approval.material_digest} approval={approval} decision={decision} extra={extra} restart={restart} io={io} acceptance={acceptance} />
        </>
      ) : (
        <p className="nd-note" role="status" data-cannot-answer={approval.cannot_answer_reason ?? "not_owner"}>
          {t(CANNOT_ANSWER_KEYS[approval.cannot_answer_reason ?? "not_owner"])}{" "}
          {approval.cannot_answer_reason === "unconfirmed" ? <UnconfirmedReasons unconfirmed={approval.unconfirmed ?? []} /> : null}
        </p>
      )}
    </KeptAnswerContext>
  );
}

/**
 * 承認資料と答えの欄。読み込み中・読めない・端末に無いときは、その旨を出す。titled は、フロントの枠が依頼のタイトルをもう出しているか。
 * restart は、会話から頼まれた再起動を送る口。session は、依頼を出したセッションが動いていないことの知らせで、待っているか、答えがまだ渡っていない間だけ出す
 */
export function ApprovalBody({ open, io, frame, extra, titled = false, restart, session }: { open: OpenApproval; io: ScreenIo; frame: FrameState; extra?: ReactNode; session?: ReactNode; titled?: boolean; restart?: RestartAsk }) {
  const { read, approval } = open;
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code="unavailable" onRetry={read.reload} />;
  if (read.kind === "notFound" || read.kind === "empty" || read.kind === "held") return <EmptyState kind="notFound" nextTo="/" />;
  if (approval === null) return <EmptyState kind="offlineNotCached" nextTo="/" />;
  const now = io.clock.epochMs();
  const isHeaded = headOf(approval) !== null;
  const notice = approval.state === "waiting" || isUndelivered(approval) ? session : null;
  return (
    <>
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      <div data-state="rows">
        {isHeaded ? (
          // 枠が題を出すときは、種類の印も枠が出している
          titled ? null : (
            <p>
              <StatusBadge tone="waiting" labelKey={GATE_KEYS[approval.gate]} />
            </p>
          )
        ) : (
          <>
            <Heading approval={approval} frame={frame} now={now} />
            {notice}
          </>
        )}
        <DesignImageContext value={open.loadImage}>
          <RelayMaterial approval={approval} titled={titled} under={<><PlaceLine approval={approval} frame={frame} now={now} />{notice}</>}>
            <Material approval={approval} />
          </RelayMaterial>
        </DesignImageContext>
        <div className="nd-approval-foot">
          <AnswerPart open={open} io={io} extra={extra} restart={restart} />
        </div>
      </div>
    </>
  );
}
