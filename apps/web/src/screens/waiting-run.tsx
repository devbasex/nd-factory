import { INPUT_ANSWER_MAX } from "@nd-factory/contracts/rows/local";
import { useContext, useId, useState } from "react";
import { useNavigate } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { WorkingNote } from "../ui/working-note.tsx";
import type { BellItem, WaitingItem, WaitingRun } from "./frame/bell-items.ts";
import { preparingPath } from "./local/new-session-dialog.tsx";
import { controlBlock } from "./local/session-control.tsx";
import { SessionFeedContext } from "./local/session-feed.ts";
import { useResume } from "./local/session-secrets.tsx";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// 「承認待ち・問い合わせ」で選んだ、失敗したか中断した実行の操作（docs/nd-factory/detail/web-routes.md の「止まった実行の対処」）。
// どの行にも、利用者ができる操作を置く（#974）

/** 続きを流し始めてから、止まったままならもう一度押せるようにするまで。nd ランタイムは 1 分ごとにキューを送る */
const STARTED_WAIT_MS = 3 * 60_000;

type Place = NonNullable<BellItem["place"]>;
type Stopped = Extract<BellItem["about"], { type: "failure" | "interrupted" }>;
/** 止まった実行の操作を置ける画面。「承認待ち・問い合わせ」と、ミッションモードの最初の画面の異常の行 */
export type StoppedRoute = "R16" | "R2";
type StoppedProps<R extends StoppedRoute> = {
  client: RouteClient<R>;
  io: ScreenIo;
  item: BellItem & { about: Stopped; place: Place };
  onDismissed: () => void;
  // 送れなかったときに、サインインの後に戻る所
  returnTo?: string;
  // 会話に対処を頼む文を、送る前に人が読んで直せる欄で出すか。直した文は人の文として送る
  draft?: boolean;
};

/** 止まった行の操作。続きを流せる実行には続きから実行（RunWaiting）、実行の無い項目には対処済みにするを出し、どちらにも会話に対処を頼むを置く */
export function StoppedWaiting<R extends StoppedRoute>({ client, io, item, onDismissed, returnTo = "/approvals", draft = false }: StoppedProps<R>) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload: feed.reload });
  const [writing, setWriting] = useState<string | null>(null);
  const { about, place } = item;
  // 会話へ送る依頼。何が止まり、なぜかを添える
  const why = about.type === "interrupted" ? [t(`screens.approvals.detail.interrupted.${about.cause}`), about.continueProblem ?? ""].filter((text) => text !== "").join("\n") : (about.reason ?? "");
  const ids = { machine_id: place.machine_id, container_id: place.container_id, session_id: place.session_id };
  const proposed = t("screens.approvals.detail.askText", { title: item.title ?? "", reason: why, record: about.recordAt ?? t("screens.approvals.detail.sessionRepository") });
  // 決まった文は人が書いた文ではないので、出所を付けて人の文と分ける（#1085）。人が直した文は、人の文として出所を付けない
  const send = (text: string) =>
    action.run("local_inputs.create", { question_id: null, answers: [text], ...(text === proposed ? { origin: "ask_conversation" } : {}) }, { ids }, "screens.approvals.detail.asked", () => setWriting(null));
  const ask = () => (draft ? setWriting(proposed) : send(proposed));
  const parts = { client, io, action, place, ask, onDismissed, returnTo };
  return (
    <>
      {item.since === null ? null : (
        <p className="nd-note" data-part="stopped-at">
          {t("screens.approvals.detail.stoppedAt")} <TimeText iso={item.since} mode="absolute" />
        </p>
      )}
      {about.run === null ? <ItemWaiting {...parts} item={about.item} /> : <RunWaiting {...parts} run={about.run} />}
      {writing === null ? null : <AskDraft text={writing} onChange={setWriting} onSend={() => send(writing)} onCancel={() => setWriting(null)} busy={action.busy} online={io.online()} />}
      <AskDialog action={action} />
    </>
  );
}

type AskDraftProps = { text: string; onChange: (text: string) => void; onSend: () => void; onCancel: () => void; busy: boolean; online: boolean };

/** 会話に対処を頼む文の案。人が読んで直してから送る */
function AskDraft({ text, onChange, onSend, onCancel, busy, online }: AskDraftProps) {
  const { t } = useI18n();
  return (
    <div data-part="ask-draft">
      <TextField label={t("screens.approvals.detail.askDraft")} value={text} onChange={onChange} multiline maxLength={INPUT_ANSWER_MAX} />
      <div className="nd-control-buttons">
        <Button variant="primary" needsConnection={!online} disabled={busy || text.trim() === ""} onClick={onSend}>
          {t("screens.approvals.actions.sendAsk")}
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          {t("screens.approvals.actions.cancelAsk")}
        </Button>
      </div>
    </div>
  );
}

type ItemWaitingProps<R extends StoppedRoute> = {
  client: RouteClient<R>;
  action: SettingsAction;
  io: ScreenIo;
  place: Place;
  item: WaitingItem | null;
  ask: () => void;
  onDismissed: () => void;
  returnTo?: string;
};

/** 対処済みにするが断られた理由の文言。見せた後に理由が変わったか項目が消えたら（state_mismatch）、そう言い、押し直し方を添える */
const markDoneRefusal = (_status: number, reason: string) => (reason === "state_mismatch" ? "screens.approvals.detail.markDoneChanged" : reasonKey(reason));

/** 実行の無い項目（リリースの失敗・セッションのリポジトリでない実行）。続きは流せないので、会話に頼むか、対処済みにする */
function ItemWaiting<R extends StoppedRoute>({ client, action, io, place, item, ask, onDismissed, returnTo = "/approvals" }: ItemWaitingProps<R>) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  // 会話に頼むと別に持ち、断られた理由を対処済みにするの文言で出す
  const done = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload: feed.reload, rejectedKey: markDoneRefusal });
  const online = io.online();
  const ids = { machine_id: place.machine_id, session_id: place.container_id };
  const busy = action.busy || done.busy;
  return (
    <div data-part="run-actions">
      <div className="nd-control-buttons">
        <Button variant="primary" needsConnection={!online} disabled={busy} onClick={ask}>
          {t("screens.approvals.actions.askConversation")}
        </Button>
        {item === null ? null : (
          <Button needsConnection={!online} disabled={busy} onClick={() => done.run("session_queue_items.dismiss", item, { ids }, "screens.approvals.detail.markedDone", onDismissed)}>
            {t("screens.approvals.actions.markDone")}
          </Button>
        )}
      </div>
      {item === null ? null : <p className="nd-note">{t("screens.approvals.detail.markDoneNote")}</p>}
      <ActionNotes action={action} online={online} />
      <ActionNotes action={done} online={online} />
      <AskDialog action={done} />
    </div>
  );
}

type ContinuedRun = NonNullable<ListRow<"session_containers.list">["continued_run"]>;

/** 続きから実行の指示（continued_run）を、この止まりから見た様子に読む */
function continuedRunOf(last: ContinuedRun | null, run: WaitingRun, nowMs: number) {
  const mine = last !== null && last.issue === run.issue ? last : null;
  // 今の止まりへの指示だけを見る。もう一度動いて止まった実行には、前の結果を出さない
  const continued = mine !== null && mine.run_updated_at === run.updatedAt ? mine : null;
  // 続きを始めた後に、また止まった。始められなかった指示は実行を動かしていないので数えない
  const again = mine !== null && mine.state !== "failed" && mine.run_updated_at < run.updatedAt ? mine : null;
  // 前と同じ工程・同じ理由で止まった。指示したときの工程を残さない前の版の指示では、同じかを言えない
  const same = again !== null && again.run_step !== undefined && again.run_step === run.stepId && (again.run_reason ?? null) === run.reason;
  return { continued, again, same, moving: isMoving(continued, nowMs) };
}

/** 指示した続きを、PC が始めているか、始めてから間もない */
function isMoving(continued: ContinuedRun | null, nowMs: number): boolean {
  return continued?.state === "starting" || (continued?.state === "started" && nowMs - Date.parse(continued.at) < STARTED_WAIT_MS);
}

type RunNotesProps = { run: WaitingRun; seen: ReturnType<typeof continuedRunOf>; stopped: boolean; containerState: ListRow<"session_containers.list">["state"]; busy: boolean };

/** 止まった工程・また止まったこと・再開が先なこと・セッションと続きの今の様子・続きを始められなかった理由 */
function RunNotes({ run, seen: { continued, again, same, moving }, stopped, containerState, busy }: RunNotesProps) {
  const { t } = useI18n();
  return (
    <>
      {run.step === null ? null : <p className="nd-note">{t("local.queue.run.stoppedStep", { step: run.step })}</p>}
      {again === null ? null : (
        <div data-part="stopped-again">
          <p>
            {t("screens.approvals.detail.again.stopped")} <TimeText iso={run.updatedAt} mode="absolute" />
          </p>
          {same ? <p>{t("screens.approvals.detail.again.same")}</p> : null}
        </div>
      )}
      {stopped ? <p>{t("screens.approvals.detail.resumeFirst")}</p> : null}
      {containerState === "resuming" || containerState === "stopping" ? <WorkingNote label={t(containerState === "stopping" ? "local.control.progress.stopping" : "local.control.progress.preparing")} /> : null}
      {moving ? <WorkingNote label={t(`screens.approvals.detail.continued.${continued?.state === "starting" ? "starting" : "started"}`)} /> : null}
      {continued?.state === "failed" && continued.problem !== null && !busy ? (
        <div role="alert" data-part="continue-problem">
          <p>{t(reasonKey(continued.problem.code))}</p>
          {continued.problem.text === "" ? null : <pre className="nd-plain">{continued.problem.text}</pre>}
        </div>
      ) : null}
    </>
  );
}

type RunWaitingProps<R extends StoppedRoute> = { client: RouteClient<R>; io: ScreenIo; action: SettingsAction; place: Place; run: WaitingRun; ask: () => void; onDismissed: () => void };

/** 続きから実行・会話に対処を頼む・一覧から削除。セッションが動いていなければ、続きから実行の代わりに再開を出す */
function RunWaiting<R extends StoppedRoute>({ client, io, action, place, run, ask, onDismissed }: RunWaitingProps<R>) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const note = useId();
  const feed = useContext(SessionFeedContext);
  const ids = { machine_id: place.machine_id, session_id: place.container_id };
  const resume = useResume(client, (values) => action.run("session_containers.resume", values, { ids }, "local.start.started", () => void navigate(preparingPath(ids.machine_id, ids.session_id))));
  const container = feed.containers.find((c) => c.machine_id === ids.machine_id && c.session_id === ids.session_id);
  if (container === undefined) return null;

  const online = io.online();
  const machine = feed.machines.find((m) => m.machine_id === ids.machine_id) ?? null;
  const block = controlBlock("resume", { online, machine, teamId: feed.projects.find((p) => p.project_id === container.project_id)?.team_id ?? null });
  const seen = continuedRunOf(container.continued_run ?? null, run, io.clock.epochMs());
  const { same, moving } = seen;
  const stopped = container.state === "stopped" || container.state === "failed";
  const ready = container.state === "running" && !moving;
  const target = { issue: run.issue, updated_at: run.updatedAt };
  // 同じ所でまた止まった動いているセッションでは、原因を直すのが先なので、会話に頼むを主のボタンにする
  const askFirst = same && !stopped;
  const pressable = { disabled: action.busy || resume.reading || block !== null, "aria-describedby": block === null ? undefined : note };
  const askButton = (
    <Button variant={askFirst ? "primary" : "normal"} needsConnection={!online} disabled={action.busy} onClick={ask}>
      {t("screens.approvals.actions.askConversation")}
    </Button>
  );
  return (
    <div data-part="run-actions">
      <RunNotes run={run} seen={seen} stopped={stopped} containerState={container.state} busy={action.busy} />
      <div className="nd-control-buttons">
        {askFirst ? askButton : null}
        {stopped ? (
          <Button variant="primary" {...pressable} onClick={() => resume.press(container)}>
            {t("local.control.resume")}
          </Button>
        ) : null}
        {/* 原因が外で直ったかは判定できないので、同じ理由で止まっても押せるまま残す */}
        {ready ? (
          <Button variant={askFirst ? "normal" : "primary"} {...pressable} onClick={() => action.run("session_runs.continue", target, { ids }, "screens.approvals.detail.continued.sent")}>
            {t("screens.approvals.actions.continueRun")}
          </Button>
        ) : null}
        {askFirst ? null : askButton}
        <Button needsConnection={!online} disabled={action.busy} onClick={() => action.run("session_runs.dismiss", target, { ids }, "screens.approvals.detail.dismissed", onDismissed)}>
          {t("screens.approvals.actions.dismissRun")}
        </Button>
      </div>
      {block !== null && (stopped || ready) ? (
        <p className="nd-note" id={note}>
          {t(block)}
        </p>
      ) : null}
      <p className="nd-note">{t("screens.approvals.detail.dismissNote")}</p>
      {/* 始める間は、上の今の様子だけを出す */}
      <ActionNotes action={moving && action.note?.alert === false ? { ...action, note: null } : action} online={online} />
      {resume.dialog}
    </div>
  );
}

type Resumable = BellItem & { about: Extract<BellItem["about"], { type: "resume" }> };

/**
 * 捌く会話が無いセッションの失敗をまとめた行（#1656）。理由・人がすること・捌かれていない失敗の数を出し、止まったセッションには再開を置く。
 * 動いていても会話の無いセッションは、会話を開くリンク（ConversationLink）か、セッションの一覧から会話を始める
 */
export function ResumeWaiting<R extends StoppedRoute>({ client, io, item, returnTo = "/approvals" }: { client: RouteClient<R>; io: ScreenIo; item: Resumable; returnTo?: string }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const note = useId();
  const feed = useContext(SessionFeedContext);
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload: feed.reload });
  const ids = { machine_id: item.about.machineId, session_id: item.about.containerId };
  const resume = useResume(client, (values) => action.run("session_containers.resume", values, { ids }, "local.start.started", () => void navigate(preparingPath(ids.machine_id, ids.session_id))));
  const container = feed.containers.find((c) => c.machine_id === ids.machine_id && c.session_id === ids.session_id);
  const online = io.online();
  const machine = feed.machines.find((m) => m.machine_id === ids.machine_id) ?? null;
  const block = container === undefined ? null : controlBlock("resume", { online, machine, teamId: feed.projects.find((p) => p.project_id === container.project_id)?.team_id ?? null });
  const stopped = container?.state === "stopped" || container?.state === "failed";
  return (
    <div data-part="resume-waiting">
      <DetailList
        items={[
          { name: t("local.queue.escalated.todo"), value: <span data-part="resume-todo">{t("screens.approvals.detail.resume.todo")}</span> },
          { name: t("local.queue.escalated.why"), value: <span data-part="resume-why">{t("screens.approvals.detail.resume.why")}</span> },
        ]}
      />
      <p data-part="resume-count">{t("screens.approvals.detail.resume.count", { count: item.about.count })}</p>
      {container !== undefined && stopped ? (
        <div className="nd-control-buttons">
          <Button variant="primary" disabled={action.busy || resume.reading || block !== null} aria-describedby={block === null ? undefined : note} onClick={() => resume.press(container)}>
            {t("local.control.resume")}
          </Button>
        </div>
      ) : null}
      {block !== null && stopped ? (
        <p className="nd-note" id={note}>
          {t(block)}
        </p>
      ) : null}
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      {resume.dialog}
    </div>
  );
}
