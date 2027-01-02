import type { LocalQuestion } from "@nd-factory/contracts/local-question";
import { shortSessionId, type TerminalWaitingKind } from "@nd-factory/contracts/rows/local";
import { type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatElapsed } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { CopyButton } from "../ui/copy-button.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { TimeText } from "../ui/time-text.tsx";
import type { BellItem } from "./frame/bell-items.ts";
import { useDetailTalk } from "./frame/talk-request.ts";
import { type AskedQuestion, askedQuestionsOf } from "./local/chunks.ts";
import { EditorOpenerContext } from "./local/editor-open.tsx";
import { NO_KEPT_DRAFTS } from "./local/kept-draft.ts";
import { type LocalInput, QuestionAnswer, type QuestionAnswers, QuestionAnswersContext } from "./local/question-answer.tsx";
import { EscalatedNoteText } from "./local/queue-panel.tsx";
import { SessionFeedContext, useIsHeld } from "./local/session-feed.ts";
import { connectCommand } from "./local/terminal-dialog.tsx";
import { containerOfRow } from "./local/session-list.ts";
import { sessionPath } from "./local/session-nav.tsx";
import { ApprovalBody, useApproval } from "./shared/approval-answer.tsx";
import type { Approval } from "./shared/approval-material.tsx";
import { approvalTitle } from "./shared/approval-title.ts";
import { SessionHaltNote } from "./shared/session-halt.tsx";
import { AskButton } from "./shared/approval-ask.tsx";
import { DetailMarksContext } from "./shared/detail-marks.ts";
import { KeptText } from "./shared/kept-text.tsx";
import { useRestartAsk } from "./shared/restart-ask.tsx";
import { ChangeMarksContext, createMarkGate, sessionNumbers, useIsShown, WHOLE } from "./shared/change-marks.ts";
import { useForegroundPolling } from "./shared/foreground-polling.ts";
import { AnswerProject, AnswerProjectContext, ProjectHead, type ShownProject } from "./shared/shown-project.tsx";
import { CommandBlock, RunOnMachine } from "./shared/run-on-machine.tsx";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";
import { AuthWaiting } from "./waiting-auth.tsx";
import { ConnectorWaiting } from "./waiting-connector.tsx";
import { ResumeWaiting, StoppedWaiting } from "./waiting-run.tsx";

// 「承認待ち・問い合わせ」（R16）で選んだ行の、材料と答えの欄（docs/nd-factory/detail/web-navigation.md の「承認待ち・問い合わせ」）。
// 答えの欄は会話のものをそのまま使い、答えられる人の決まりも同じにする

type Client = RouteClient<"R16">;
type Place = NonNullable<BellItem["place"]>;

/** 質問の中身を読む間隔。会話ログは、質問が開いたことより後に届くことがある */
const QUESTIONS_POLL_MS = 5_000;
/** 送った回答の状態を読む間隔。会話（R17）と同じ */
const INPUTS_POLL_MS = 2_000;

const idsOf = ({ machine_id, container_id, session_id }: Place) => ({ machine_id: machine_id as never, container_id, session_id });

/** 一覧の標準の質問の中身を、会話ログの末尾のページから読む。鍵は行の鍵で、まだ読めていない行は無い */
export function useAskedQuestions(client: Client, io: ScreenIo, items: readonly BellItem[]): ReadonlyMap<string, readonly AskedQuestion[]> {
  const [found, setFound] = useState<ReadonlyMap<string, readonly AskedQuestion[]>>(new Map());
  const wanted = items.flatMap(({ key, place, about }) => (about.type === "question" && place !== null && about.openQuestions.length > 0 ? [{ key, place, openIds: about.openQuestions }] : []));
  const missing = wanted.filter(({ key, openIds }) => !openIds.every((id) => found.get(key)?.some((q) => q.questionId === id) === true));
  const read = async (_resumed?: boolean, signal?: AbortSignal) => {
    if (!io.online()) return;
    for (const { key, place, openIds } of missing) {
      const reply = await client.call("local_messages.list", [{ ...idsOf(place), direction: "older" }]);
      signal?.throwIfAborted();
      const page = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
      if (page === undefined || !page.ok) continue;
      const asked = askedQuestionsOf(page.items, openIds);
      setFound((prev) => new Map(prev).set(key, asked));
    }
  };
  useForegroundPolling(read, QUESTIONS_POLL_MS);
  // 新しい質問が並んだら、次の間隔を待たずに読む
  const asking = wanted.map(({ openIds }) => openIds.join()).join(" ");
  useEffect(() => {
    if (asking !== "") void read().catch(() => {});
  }, [asking]);
  return found;
}

type DetailProps = { client: Client; io: ScreenIo };

type ApprovalWaitingProps = DetailProps & {
  frame: FrameState;
  approvalId: string;
  // 一覧に無い依頼では分からないので、読めた依頼のものを使う
  projectId?: string;
  onSettled: () => void;
  // 依頼が見つからないときに出すもの。無ければ「見つからない」を出す
  missing?: ReactNode;
  // 読めた依頼の題（まだ読めていなければ null）と、見つからないか見られないか
  onRead?: (read: { title: string | null; missing: boolean }) => void;
  // 一覧に無い依頼の、題の上に出すプロジェクト。一覧の行の詳細では、枠が出す
  projectOf?: (approval: Approval) => ShownProject;
};

/** 承認と `ndf ask` の質問。onSettled は、答えが確定したときに呼ぶ */
export function ApprovalWaiting({ client, io, frame, approvalId, projectId, onSettled, missing, onRead, projectOf }: ApprovalWaitingProps) {
  const { t } = useI18n();
  const open = useApproval({ client, io, approvalId, ...(projectId === undefined ? {} : { projectId }), returnTo: "/approvals", onSettled });
  const restart = useRestartAsk(client, io, "/approvals");
  const { ask, openFile } = useDetailTalk(open.approval?.place ?? null);
  const title = open.approval === null ? null : approvalTitle(open.approval, t);
  const notFound = open.read.kind === "notFound" || open.read.kind === "empty";
  useEffect(() => {
    onRead?.({ title, missing: notFound });
  }, [title, notFound]);
  if (missing !== undefined && notFound) return missing;
  const project = open.approval === null ? undefined : projectOf?.(open.approval);
  const body = (
    <EditorOpenerContext value={openFile}>
      <ApprovalBody
        open={open}
        io={io}
        frame={frame}
        restart={restart}
        session={<SessionHaltNote client={client} io={io} place={open.approval?.place ?? null} returnTo="/approvals" />}
        extra={<AskButton approval={open.approval} onAsk={ask} />}
        // 一覧の行の詳細では、枠の見出しが依頼のタイトルを出すので、資料の中で繰り返さない（#1488）
        titled={projectId !== undefined}
      />
    </EditorOpenerContext>
  );
  if (project === undefined) return body;
  return (
    <AnswerProjectContext value={project}>
      <ProjectHead project={project} />
      {body}
    </AnswerProjectContext>
  );
}

/** 標準の質問（AskUserQuestion）。会話のカードと同じ欄で答える */
function QuestionWaiting({ client, io, detailKey, place, openQuestions, asked, onSent }: DetailProps & { detailKey: string; place: Place; openQuestions: readonly string[]; asked: readonly AskedQuestion[]; onSent: () => void }) {
  const { t } = useI18n();
  const [inputs, setInputs] = useState<readonly LocalInput[]>([]);
  const { machine_id, container_id, session_id } = place;
  const readInputs = useCallback(async (_resumed?: boolean, signal?: AbortSignal) => {
    const reply = await client.call("local_inputs.list", [idsOf({ machine_id, container_id, session_id })]);
    signal?.throwIfAborted();
    const page = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
    if (page === undefined || !page.ok) throw new Error("read");
    setInputs(page.items as readonly ListRow<"local_inputs.list">[]);
  }, [client, machine_id, container_id, session_id]);
  const changes = useContext(ChangeMarksContext);
  const now = useRef(() => {});
  const gate = useMemo(() => createMarkGate(changes, io.clock, () => (changes.isInterval(machine_id, container_id) ? [WHOLE] : [])), [changes, io.clock, machine_id, container_id]);
  const isShown = useIsShown();
  useEffect(
    () =>
      changes.follow({
        machineId: machine_id,
        containerId: container_id,
        isShown,
        numbersOf: (mark) => sessionNumbers(mark, container_id, ["inputs"]),
        wake(names) {
          gate.ask(names);
          now.current();
        },
      }),
    [changes, gate, isShown, machine_id, container_id],
  );
  useForegroundPolling(gate.wrap((_names, resumed, signal) => readInputs(resumed, signal)), INPUTS_POLL_MS, false, now);
  const action = useSettingsAction(client, io, { returnTo: "/approvals", failed: "local.answer.actionFailed", reload: () => void readInputs().catch(() => {}) });
  const online = io.online();
  const held = useIsHeld(place);
  const marks = useContext(DetailMarksContext);
  const answers = useMemo<QuestionAnswers>(
    () => ({
      openQuestions,
      inputs,
      online,
      held,
      busy: action.busy,
      send: (questionId, values) => action.run("local_inputs.create", { question_id: questionId, answers: values }, { ids: { machine_id, container_id, session_id } }, "local.answer.sent", () => {
          marks.answered(detailKey, questionId);
          onSent();
        }),
      withdraw: (inputId) => action.run("local_inputs.withdraw", {}, { ids: { machine_id, input_id: inputId } }, "local.answer.withdrawn"),
      draft: null,
      // 書きかけを残すのは会話のページだけ（#1040）
      kept: NO_KEPT_DRAFTS,
      onText: (questionId, texts) => marks.wrote(detailKey, questionId, texts),
    }),
    [openQuestions, inputs, online, held, action, machine_id, container_id, session_id, onSent, marks, detailKey],
  );
  // まだ答えられる問いの文と、この端末から届いた回答の文は出さない。複数選択の回答は、選んだ案の後ろに文をつなぐ
  const hidesText = (questionId: string, text: string) => {
    const sent = inputs.filter((input) => input.question_id === questionId && input.state !== "withdrawn" && input.state !== "failed");
    if (sent.length === 0) return openQuestions.includes(questionId);
    return sent.some((input) => input.answers.some((answer) => answer === text.trim() || answer.endsWith(`, ${text.trim()}`)));
  };
  return (
    <>
      <SessionHaltNote client={client} io={io} place={place} returnTo="/approvals" />
      {asked.length === 0 ? <p className="nd-note">{t(openQuestions.length === 0 ? "screens.approvals.detail.askPreparing" : "screens.approvals.detail.questionLoading")}</p> : null}
      <QuestionAnswersContext value={answers}>
        {asked.map(({ questionId, questions }) => (
          <section key={questionId} className="nd-question-card" data-question={questionId}>
            <QuestionAnswer questions={questions}>
              <QuestionText questions={questions} />
            </QuestionAnswer>
          </section>
        ))}
      </QuestionAnswersContext>
      <KeptText detailKey={detailKey} hides={hidesText} />
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </>
  );
}

const QuestionText = ({ questions }: { questions: readonly LocalQuestion[] }) =>
  questions.map((q, i) => (
    <p key={i} className="nd-plain">
      {q.question}
    </p>
  ));

// コマンドが待つブラウザーでの承認。開く URL・入れるコード・期限
function BrowserWaiting({ approval, now }: { approval: Extract<BellItem["about"], { type: "browser" }>["approval"]; now: number }) {
  const { t, locale, timeZone } = useI18n();
  return (
    <>
      <p>{t("screens.approvals.detail.browser", { command: approval.command })}</p>
      <DetailList
        items={[
          {
            name: t("screens.approvals.detail.url"),
            value: (
              <a className="nd-inline" href={approval.url} target="_blank" rel="noopener noreferrer">
                {approval.url}
              </a>
            ),
          },
          {
            name: t("screens.approvals.detail.code"),
            value: (
              <>
                <code data-part="code">{approval.code}</code> <CopyButton text={approval.code} labelKey="copy.deviceCode" />
              </>
            ),
          },
          {
            name: t("screens.approvals.detail.expires"),
            value: (
              <>
                <TimeText iso={approval.expires_at} mode="absolute" />{" "}
                {/* 残りの時間。経過の書き方を、今から期限までに当てる */}
                <span className="nd-note">{t("screens.approvals.detail.left", { time: formatElapsed(new Date(now).toISOString(), Date.parse(approval.expires_at), { locale, timeZone }) })}</span>
              </>
            ),
          },
        ]}
      />
      <AnswerProject />
      <p className="nd-note">{t("screens.approvals.detail.browserCare")}</p>
    </>
  );
}

// 端末の選択画面の種類の文言。見分けられなければ「選択画面」とだけ出す
const CHOICE_KEYS = {
  account: "screens.approvals.detail.choices.account",
  trust: "screens.approvals.detail.choices.trust",
  permission: "screens.approvals.detail.choices.permission",
  other: "screens.approvals.detail.choices.other",
} as const satisfies Record<TerminalWaitingKind, MessageKey>;

// 端末での選択。フロントからは答えられないので、どの PC のどのセッションが何を聞いているかと、つなぐコマンドを出す
function PermissionWaiting({ item, place, choice }: { item: BellItem; place: Place; choice: TerminalWaitingKind }) {
  const { t } = useI18n();
  const { machines, containers, projects } = useContext(SessionFeedContext);
  const machine = machines.find((m) => m.machine_id === place.machine_id);
  const container = containerOfRow(place, containers);
  const project = projects.find((p) => p.project_id === container?.project_id)?.name;
  const session = [item.session, container?.short_id == null ? null : shortSessionId(container.short_id)].filter((part) => part !== null).join(" ・ ");
  return (
    <>
      {machine === undefined ? null : <RunOnMachine machine={machine} />}
      <DetailList
        items={[
          ...(session === "" ? [] : [{ name: t("screens.approvals.detail.session"), value: session }]),
          ...(project === undefined ? [] : [{ name: t("screens.approvals.detail.project"), value: project }]),
          { name: t("screens.approvals.detail.choice"), value: t(CHOICE_KEYS[choice]) },
        ]}
      />
      <AnswerProject />
      <p>{t("screens.approvals.detail.permission")}</p>
      <CommandBlock command={connectCommand(place)} />
    </>
  );
}

type AboutOf<T extends BellItem["about"]["type"]> = Extract<BellItem["about"], { type: T }>;

// 失敗したか中断した実行。理由と、会話があれば対処の操作を出す
function RunWaiting({ client, io, item, about, onDismissed }: DetailProps & { item: BellItem; about: AboutOf<"failure" | "interrupted">; onDismissed: () => void }) {
  const { t } = useI18n();
  const { place } = item;
  return (
    <>
      {about.escalated == null ? null : <EscalatedNoteText note={about.escalated} />}
      <p className="nd-plain">{about.type === "interrupted" ? t(`screens.approvals.detail.interrupted.${about.cause}`) : (about.reason ?? t("screens.approvals.detail.noReason"))}</p>
      {about.type === "interrupted" && about.continueProblem !== null ? (
        <div data-part="resume-problem">
          <p>{t("screens.approvals.detail.interrupted.notContinued")}</p>
          {about.continueProblem === "" ? null : <pre className="nd-plain">{about.continueProblem}</pre>}
        </div>
      ) : null}
      {place === null ? (
        <p>{t("screens.approvals.detail.noConversation")}</p>
      ) : (
        <>
          <StoppedWaiting client={client} io={io} item={{ ...item, about, place }} onDismissed={onDismissed} />
          <p>
            <Link className="nd-link-block" to={item.to}>
              {t("screens.approvals.detail.openRun")}
            </Link>
          </p>
        </>
      )}
    </>
  );
}

// 切れたログイン。reason は計画が認証切れで止まったわけで、セッションを始められない準備の失敗では無い
function LoginWaiting({ reason, to }: { reason: AboutOf<"login">["reason"]; to: string }) {
  const { t } = useI18n();
  return (
    <>
      <p>{t(reason === undefined ? "screens.approvals.detail.login" : "screens.approvals.detail.loginExpired")}</p>
      {reason == null ? null : <p className="nd-plain">{reason}</p>}
      <AnswerProject />
      <p>
        <Link className="nd-link-block" to={to}>
          {t(reason === undefined ? "screens.approvals.detail.openLogin" : "screens.approvals.detail.openAuth")}
        </Link>
      </p>
    </>
  );
}

/** 承認の依頼のほかの、待っているもの */
export function ItemWaiting({ client, io, item, asked, onSent, onDismissed, onAnswered }: DetailProps & { item: BellItem; asked: readonly AskedQuestion[]; onSent: () => void; onDismissed: () => void; onAnswered: (message: MessageKey) => void }) {
  const { about, place } = item;
  const marks = useContext(DetailMarksContext);
  useEffect(() => marks.opened(item.key, false), [marks, item.key]);
  return (
    <>
      {about.type === "question" && place !== null ? <QuestionWaiting client={client} io={io} detailKey={item.key} place={place} openQuestions={about.openQuestions} asked={asked} onSent={onSent} /> : null}
      {about.type === "permission" && place !== null ? <PermissionWaiting item={item} place={place} choice={about.choice} /> : null}
      {about.type === "browser" ? <BrowserWaiting approval={about.approval} now={io.clock.epochMs()} /> : null}
      {about.type === "failure" || about.type === "interrupted" ? <RunWaiting client={client} io={io} item={item} about={about} onDismissed={onDismissed} /> : null}
      {about.type === "connector" ? <ConnectorWaiting client={client} io={io} confirmation={about.confirmation} session={item.session} onAnswered={onAnswered} /> : null}
      {about.type === "auth" ? <AuthWaiting client={client} io={io} request={about.request} sessions={about.sessions} onAnswered={onAnswered} /> : null}
      {about.type === "resume" ? <ResumeWaiting client={client} io={io} item={{ ...item, about }} /> : null}
      {about.type === "login" ? <LoginWaiting reason={about.reason} to={item.to} /> : null}
    </>
  );
}

/** 待っているものの会話へのリンク。会話が残っていなければ出さない */
export function ConversationLink({ place }: { place: BellItem["place"] }) {
  const { t } = useI18n();
  return place === null ? null : (
    <p>
      <Link className="nd-link-block" to={sessionPath(place)} data-part="conversation">
        {t("screens.approvals.detail.conversation")}
      </Link>
    </p>
  );
}
